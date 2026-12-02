package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sort"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

const schema = `
CREATE TABLE IF NOT EXISTS stickers (
  key         TEXT PRIMARY KEY,           -- e.g. "56_1"
  source      TEXT NOT NULL DEFAULT '',   -- where it came from ("gbot", "upload")
  label       TEXT NOT NULL DEFAULT '',
  enabled     INTEGER NOT NULL DEFAULT 1,
  original    TEXT NOT NULL DEFAULT '',   -- filename in originals/, '' if none
  crop_x      INTEGER NOT NULL DEFAULT 0, -- cutout's offset inside the original
  crop_y      INTEGER NOT NULL DEFAULT 0,
  edited      INTEGER NOT NULL DEFAULT 0, -- 1 when edits/<key>.png is the current image
  rev         INTEGER NOT NULL DEFAULT 0, -- bumps on every image change (cache busting)
  created_at  TEXT NOT NULL DEFAULT '',
  updated_at  TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS tags (
  key TEXT NOT NULL REFERENCES stickers(key) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (key, tag)
);
`

// Columns added after the first release. Each runs once; "duplicate column"
// errors on later starts are expected and ignored.
var migrations = []string{
	`CREATE TABLE IF NOT EXISTS publishes (
	   id       INTEGER PRIMARY KEY AUTOINCREMENT,
	   at       TEXT NOT NULL,
	   count    INTEGER NOT NULL,
	   uploaded INTEGER NOT NULL,
	   removed  INTEGER NOT NULL,
	   files    TEXT NOT NULL  -- JSON list of remote image names in that pack
	 )`,
	`ALTER TABLE stickers ADD COLUMN status TEXT NOT NULL DEFAULT ''`, // '' ready | queued | cutting | failed
	`ALTER TABLE stickers ADD COLUMN error TEXT NOT NULL DEFAULT ''`,
}

// Cut status values.
const (
	StatusReady   = ""
	StatusQueued  = "queued"
	StatusCutting = "cutting"
	StatusFailed  = "failed"
)

type Sticker struct {
	Key         string   `json:"key"`
	Source      string   `json:"source"`
	Label       string   `json:"label"`
	Enabled     bool     `json:"enabled"`
	Original    string   `json:"-"`
	HasOriginal bool     `json:"hasOriginal"`
	CropX       int      `json:"-"`
	CropY       int      `json:"-"`
	Edited      bool     `json:"edited"`
	Rev         int      `json:"rev"`
	Tags        []string `json:"tags"`
	CreatedAt   string   `json:"createdAt"`
	UpdatedAt   string   `json:"updatedAt"`
	Status      string   `json:"status"`
	Error       string   `json:"error"`
}

type Store struct{ db *sql.DB }

func openStore(path string) (*Store, error) {
	db, err := sql.Open("sqlite", path+"?_pragma=foreign_keys(1)&_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1) // SQLite: one writer; keeps things simple and safe
	if _, err := db.Exec(schema); err != nil {
		return nil, fmt.Errorf("schema: %w", err)
	}
	for _, m := range migrations {
		if _, err := db.Exec(m); err != nil && !strings.Contains(err.Error(), "duplicate column") {
			return nil, fmt.Errorf("migrate: %w", err)
		}
	}
	return &Store{db: db}, nil
}

func now() string { return time.Now().UTC().Format(time.RFC3339) }

func normTag(t string) string { return strings.ToLower(strings.TrimSpace(t)) }

func (s *Store) list() ([]*Sticker, error) {
	// Newest first, so fresh uploads sit at the top of the library.
	rows, err := s.db.Query(`SELECT key, source, label, enabled, original, crop_x, crop_y, edited, rev, created_at, updated_at, status, error FROM stickers ORDER BY created_at DESC, key`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*Sticker
	byKey := map[string]*Sticker{}
	for rows.Next() {
		st := &Sticker{Tags: []string{}}
		if err := rows.Scan(&st.Key, &st.Source, &st.Label, &st.Enabled, &st.Original, &st.CropX, &st.CropY, &st.Edited, &st.Rev, &st.CreatedAt, &st.UpdatedAt, &st.Status, &st.Error); err != nil {
			return nil, err
		}
		st.HasOriginal = st.Original != ""
		out = append(out, st)
		byKey[st.Key] = st
	}
	trows, err := s.db.Query(`SELECT key, tag FROM tags ORDER BY tag`)
	if err != nil {
		return nil, err
	}
	defer trows.Close()
	for trows.Next() {
		var k, t string
		if err := trows.Scan(&k, &t); err != nil {
			return nil, err
		}
		if st := byKey[k]; st != nil {
			st.Tags = append(st.Tags, t)
		}
	}
	return out, nil
}

func (s *Store) get(key string) (*Sticker, error) {
	all, err := s.list() // ~hundreds of rows; fine and keeps tag loading in one place
	if err != nil {
		return nil, err
	}
	for _, st := range all {
		if st.Key == key {
			return st, nil
		}
	}
	return nil, sql.ErrNoRows
}

type Patch struct {
	Enabled *bool     `json:"enabled"`
	Label   *string   `json:"label"`
	Tags    *[]string `json:"tags"` // replaces the whole set
}

func (s *Store) patch(key string, p Patch) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	res, err := tx.Exec(`UPDATE stickers SET updated_at=? WHERE key=?`, now(), key)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	if p.Enabled != nil {
		if _, err := tx.Exec(`UPDATE stickers SET enabled=? WHERE key=?`, *p.Enabled, key); err != nil {
			return err
		}
	}
	if p.Label != nil {
		if _, err := tx.Exec(`UPDATE stickers SET label=? WHERE key=?`, strings.TrimSpace(*p.Label), key); err != nil {
			return err
		}
	}
	if p.Tags != nil {
		if _, err := tx.Exec(`DELETE FROM tags WHERE key=?`, key); err != nil {
			return err
		}
		for _, t := range *p.Tags {
			if t = normTag(t); t != "" {
				if _, err := tx.Exec(`INSERT OR IGNORE INTO tags(key, tag) VALUES(?, ?)`, key, t); err != nil {
					return err
				}
			}
		}
	}
	return tx.Commit()
}

type Bulk struct {
	Keys    []string `json:"keys"`
	Enabled *bool    `json:"enabled"`
	Add     []string `json:"add"`
	Remove  []string `json:"remove"`
}

func (s *Store) bulk(b Bulk) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	ts := now()
	for _, k := range b.Keys {
		if b.Enabled != nil {
			if _, err := tx.Exec(`UPDATE stickers SET enabled=?, updated_at=? WHERE key=?`, *b.Enabled, ts, k); err != nil {
				return err
			}
		}
		for _, t := range b.Add {
			if t = normTag(t); t != "" {
				if _, err := tx.Exec(`INSERT OR IGNORE INTO tags(key, tag) SELECT key, ? FROM stickers WHERE key=?`, t, k); err != nil {
					return err
				}
			}
		}
		for _, t := range b.Remove {
			if _, err := tx.Exec(`DELETE FROM tags WHERE key=? AND tag=?`, k, normTag(t)); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}

// create inserts a new sticker (e.g. an upload) with its tags.
func (s *Store) create(st *Sticker) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	ts := now()
	if _, err := tx.Exec(`INSERT INTO stickers(key, source, label, enabled, original, created_at, updated_at, status)
		VALUES(?,?,?,?,?,?,?,?)`, st.Key, st.Source, st.Label, st.Enabled, st.Original, ts, ts, st.Status); err != nil {
		return err
	}
	for _, t := range st.Tags {
		if t = normTag(t); t != "" {
			if _, err := tx.Exec(`INSERT OR IGNORE INTO tags(key, tag) VALUES(?, ?)`, st.Key, t); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}

func (s *Store) setStatus(key, status, msg string) error {
	_, err := s.db.Exec(`UPDATE stickers SET status=?, error=?, updated_at=? WHERE key=?`, status, msg, now(), key)
	return err
}

// setCut records a fresh automatic cut: new crop offset, edits cleared.
func (s *Store) setCut(key string, cropX, cropY int) error {
	_, err := s.db.Exec(`UPDATE stickers SET status='', error='', crop_x=?, crop_y=?, edited=0, rev=rev+1, updated_at=? WHERE key=?`,
		cropX, cropY, now(), key)
	return err
}

func (s *Store) recordPublish(at string, count, uploaded, removed int, files []string) error {
	j, _ := json.Marshal(files)
	_, err := s.db.Exec(`INSERT INTO publishes(at, count, uploaded, removed, files) VALUES(?,?,?,?,?)`,
		at, count, uploaded, removed, string(j))
	return err
}

func (s *Store) lastPublish() (at string, count int, err error) {
	err = s.db.QueryRow(`SELECT at, count FROM publishes ORDER BY id DESC LIMIT 1`).Scan(&at, &count)
	if errors.Is(err, sql.ErrNoRows) {
		return "", 0, nil
	}
	return at, count, err
}

// previousPublishFiles returns the image names of the newest publish (called
// before the new one is recorded, so "previous" from the new publish's view).
func (s *Store) previousPublishFiles() ([]string, error) {
	var j string
	err := s.db.QueryRow(`SELECT files FROM publishes ORDER BY id DESC LIMIT 1`).Scan(&j)
	if err != nil {
		return nil, err
	}
	var files []string
	return files, json.Unmarshal([]byte(j), &files)
}

// changedSince counts stickers touched after a publish ('' = never published).
func (s *Store) changedSince(at string) (int, error) {
	var n int
	err := s.db.QueryRow(`SELECT COUNT(*) FROM stickers WHERE updated_at > ?`, at).Scan(&n)
	return n, err
}

// unfinished lists stickers whose cut never completed (e.g. after a restart).
func (s *Store) unfinished() ([]string, error) {
	rows, err := s.db.Query(`SELECT key FROM stickers WHERE status IN (?, ?) ORDER BY created_at`, StatusQueued, StatusCutting)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var keys []string
	for rows.Next() {
		var k string
		if err := rows.Scan(&k); err != nil {
			return nil, err
		}
		keys = append(keys, k)
	}
	return keys, nil
}

func (s *Store) setEdited(key string, edited bool) error {
	_, err := s.db.Exec(`UPDATE stickers SET edited=?, rev=rev+1, updated_at=? WHERE key=?`, edited, now(), key)
	return err
}

type TagCount struct {
	Tag   string `json:"tag"`
	Count int    `json:"count"`
}

func (s *Store) tagCounts() ([]TagCount, error) {
	rows, err := s.db.Query(`SELECT tag, COUNT(*) FROM tags GROUP BY tag`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []TagCount{}
	for rows.Next() {
		var tc TagCount
		if err := rows.Scan(&tc.Tag, &tc.Count); err != nil {
			return nil, err
		}
		out = append(out, tc)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Count > out[j].Count })
	return out, nil
}

// ── Import ──────────────────────────────────────────────────────────────────

type SeedRow struct {
	Key       string   `json:"key"`
	Source    string   `json:"source"`
	Label     string   `json:"label"`
	Enabled   bool     `json:"enabled"`
	Original  string   `json:"original"`
	CropX     int      `json:"crop_x"`
	CropY     int      `json:"crop_y"`
	Tags      []string `json:"tags"`
	CreatedAt string   `json:"created_at"`
}

// importSeed adds stickers that aren't in the DB yet. Existing rows are left
// alone so re-running an import never clobbers edits, toggles or tags.
func (s *Store) importSeed(path string) (added int, err error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return 0, err
	}
	var seed []SeedRow
	if err := json.Unmarshal(raw, &seed); err != nil {
		return 0, err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	ts := now()
	for _, r := range seed {
		res, err := tx.Exec(`INSERT OR IGNORE INTO stickers(key, source, label, enabled, original, crop_x, crop_y, created_at, updated_at)
			VALUES(?,?,?,?,?,?,?,?,?)`, r.Key, r.Source, r.Label, r.Enabled, r.Original, r.CropX, r.CropY, r.CreatedAt, ts)
		if err != nil {
			return 0, err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			continue
		}
		added++
		for _, t := range r.Tags {
			if t = normTag(t); t != "" {
				if _, err := tx.Exec(`INSERT OR IGNORE INTO tags(key, tag) VALUES(?, ?)`, r.Key, t); err != nil {
					return 0, err
				}
			}
		}
	}
	return added, tx.Commit()
}
