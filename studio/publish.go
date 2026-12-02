package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/gen2brain/webp"
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
	xdraw "golang.org/x/image/draw"
)

// Publishing turns the enabled stickers into a static snapshot that the Momo
// app downloads:
//
//	pack.json              list of stickers, tags and filters (small, short cache)
//	images/<sha256>.webp   one file per sticker image, named by content (cache forever)
//
// Because images are named by their content, an edit produces a new file and
// unchanged stickers are never re-uploaded. pack.json is replaced last, so a
// reader never sees a pack pointing at images that aren't there yet.

const (
	publishMaxSide = 640 // the app draws stickers at most ~600px
	publishQuality = 85
)

type PublishConfig struct {
	Target     string // "user@host[:port]"
	KeyFile    string // private key for the target
	KnownHosts string // known_hosts file pinning the target's host key
	PublicURL  string // where the snapshot is served, for display
}

func (c PublishConfig) ready() error {
	if c.Target == "" {
		return errors.New("publishing isn't set up (PUBLISH_TARGET is empty)")
	}
	return nil
}

type PublishState struct {
	Running   bool   `json:"running"`
	Step      string `json:"step"`
	Done      int    `json:"done"`
	Total     int    `json:"total"`
	Error     string `json:"error"`
	LastAt    string `json:"lastAt"`
	LastCount int    `json:"lastCount"`
	Pending   int    `json:"pending"` // stickers changed since the last publish
	PublicURL string `json:"publicUrl"`
	Enabled   bool   `json:"enabled"`
}

type Publisher struct {
	cfg   PublishConfig
	mu    sync.Mutex
	state PublishState
}

type packImage struct {
	File  string   `json:"file"`
	Tags  []string `json:"tags"`
	Label string   `json:"label,omitempty"`
}

type packFilter struct {
	ID    string   `json:"id"`
	Label string   `json:"label"`
	Tags  []string `json:"tags"`
}

type packFile struct {
	Name    string       `json:"name"`
	Version string       `json:"version"`
	Filters []packFilter `json:"filters"`
	Images  []packImage  `json:"images"`
}

// Tags that are only for curation in the studio, never shipped.
var internalTags = map[string]bool{"new": true}

// ── HTTP ────────────────────────────────────────────────────────────────────

func (s *Server) publishStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, s.publishSnapshot())
}

func (s *Server) publishSnapshot() PublishState {
	s.pub.mu.Lock()
	st := s.pub.state
	s.pub.mu.Unlock()
	st.PublicURL = s.pub.cfg.PublicURL
	st.Enabled = s.pub.cfg.ready() == nil
	if last, n, err := s.store.lastPublish(); err == nil {
		st.LastAt, st.LastCount = last, n
		st.Pending, _ = s.store.changedSince(last)
	}
	return st
}

func (s *Server) startPublish(w http.ResponseWriter, r *http.Request) {
	if err := s.pub.cfg.ready(); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	s.pub.mu.Lock()
	if s.pub.state.Running {
		s.pub.mu.Unlock()
		http.Error(w, "a publish is already running", http.StatusConflict)
		return
	}
	s.pub.state = PublishState{Running: true, Step: "Preparing"}
	s.pub.mu.Unlock()

	go func() {
		err := s.publish()
		s.pub.mu.Lock()
		s.pub.state.Running = false
		if err != nil {
			s.pub.state.Error = err.Error()
			s.pub.state.Step = "Failed"
			log.Printf("publish failed: %v", err)
		} else {
			s.pub.state.Step = "Done"
		}
		s.pub.mu.Unlock()
	}()
	writeJSON(w, s.publishSnapshot())
}

func (s *Server) progress(step string, done, total int) {
	s.pub.mu.Lock()
	s.pub.state.Step, s.pub.state.Done, s.pub.state.Total = step, done, total
	s.pub.mu.Unlock()
}

// ── Build + upload ──────────────────────────────────────────────────────────

func (s *Server) publish() error {
	started := now()
	all, err := s.store.list()
	if err != nil {
		return err
	}
	var live []*Sticker
	for _, st := range all {
		if st.Enabled && st.Status == StatusReady {
			live = append(live, st)
		}
	}
	// Oldest first: a stable order keeps pack.json diffs readable.
	sort.Slice(live, func(i, j int) bool { return live[i].CreatedAt < live[j].CreatedAt })

	cacheDir := filepath.Join(s.img.dir, "publish", "cache")
	if err := os.MkdirAll(cacheDir, 0o755); err != nil {
		return err
	}

	pack := packFile{
		Name:    "Momo & Friends",
		Version: started,
		Filters: []packFilter{
			{ID: "momo", Label: "Momo", Tags: []string{"momo"}},
			{ID: "friends", Label: "Friends of Momo", Tags: []string{}},
		},
	}
	files := map[string]string{} // remote name -> local path
	for i, st := range live {
		s.progress("Preparing images", i, len(live))
		local, name, err := s.encodeForPublish(st, cacheDir)
		if err != nil {
			return fmt.Errorf("%s: %w", st.Key, err)
		}
		files["images/"+name] = local
		tags := []string{}
		for _, t := range st.Tags {
			if !internalTags[t] {
				tags = append(tags, t)
			}
		}
		pack.Images = append(pack.Images, packImage{File: "images/" + name, Tags: tags, Label: st.Label})
	}
	manifest, err := json.MarshalIndent(pack, "", " ")
	if err != nil {
		return err
	}

	s.progress("Connecting", 0, 0)
	client, err := s.pub.dial()
	if err != nil {
		return err
	}
	defer client.Close()

	if err := client.MkdirAll("images"); err != nil {
		return fmt.Errorf("remote mkdir: %w", err)
	}
	have := map[string]bool{}
	if entries, err := client.ReadDir("images"); err == nil {
		for _, e := range entries {
			have["images/"+e.Name()] = true
		}
	}
	var missing []string
	for name := range files {
		if !have[name] {
			missing = append(missing, name)
		}
	}
	sort.Strings(missing)
	for i, name := range missing {
		s.progress("Uploading images", i, len(missing))
		if err := uploadFile(client, files[name], name); err != nil {
			return fmt.Errorf("upload %s: %w", name, err)
		}
	}

	s.progress("Updating pack.json", 0, 0)
	if err := uploadBytes(client, manifest, "pack.json"); err != nil {
		return fmt.Errorf("upload pack.json: %w", err)
	}

	// Images used by neither this pack nor the previous one can go: an app
	// still holding the previous pack.json can finish downloading it.
	prev, _ := s.store.previousPublishFiles()
	keep := map[string]bool{}
	for name := range files {
		keep[name] = true
	}
	for _, name := range prev {
		keep[name] = true
	}
	removed := 0
	for name := range have {
		if !keep[name] && strings.HasSuffix(name, ".webp") {
			if err := client.Remove(name); err == nil {
				removed++
			}
		}
	}

	names := make([]string, 0, len(files))
	for name := range files {
		names = append(names, name)
	}
	if err := s.store.recordPublish(started, len(live), len(missing), removed, names); err != nil {
		return err
	}
	log.Printf("published %d stickers (%d uploaded, %d removed)", len(live), len(missing), removed)
	return nil
}

// encodeForPublish returns a cached WebP of the sticker's current image and
// its content-addressed name. The cache key includes rev, so edits re-encode.
func (s *Server) encodeForPublish(st *Sticker, cacheDir string) (local, name string, err error) {
	cached := filepath.Join(cacheDir, fmt.Sprintf("%s_%d.webp", st.Key, st.Rev))
	data, err := os.ReadFile(cached)
	if err != nil {
		src, err := loadImage(s.img.currentPath(st))
		if err != nil {
			return "", "", err
		}
		b := src.Bounds()
		scale := min(1, float64(publishMaxSide)/float64(max(b.Dx(), b.Dy())))
		w, h := max(1, int(float64(b.Dx())*scale)), max(1, int(float64(b.Dy())*scale))
		dst := image.NewNRGBA(image.Rect(0, 0, w, h))
		xdraw.CatmullRom.Scale(dst, dst.Bounds(), src, b, xdraw.Over, nil)
		var buf bytes.Buffer
		if err := webp.Encode(&buf, dst, webp.Options{Quality: publishQuality, Method: 4}); err != nil {
			return "", "", fmt.Errorf("webp: %w", err)
		}
		data = buf.Bytes()
		if err := os.WriteFile(cached, data, 0o644); err != nil {
			return "", "", err
		}
	}
	sum := sha256.Sum256(data)
	return cached, hex.EncodeToString(sum[:16]) + ".webp", nil
}

// ── SFTP ────────────────────────────────────────────────────────────────────

type sftpConn struct {
	*sftp.Client
	ssh *ssh.Client
}

func (c *sftpConn) Close() error {
	c.Client.Close()
	return c.ssh.Close()
}

func (p *Publisher) dial() (*sftpConn, error) {
	user, host, ok := strings.Cut(p.cfg.Target, "@")
	if !ok {
		return nil, fmt.Errorf("PUBLISH_TARGET should look like user@host, got %q", p.cfg.Target)
	}
	if _, _, err := net.SplitHostPort(host); err != nil {
		host = net.JoinHostPort(host, "22")
	}
	keyBytes, err := os.ReadFile(p.cfg.KeyFile)
	if err != nil {
		return nil, fmt.Errorf("publish key: %w", err)
	}
	signer, err := ssh.ParsePrivateKey(keyBytes)
	if err != nil {
		return nil, fmt.Errorf("publish key: %w", err)
	}
	hostKey, err := knownHostKey(p.cfg.KnownHosts)
	if err != nil {
		return nil, err
	}
	conn, err := ssh.Dial("tcp", host, &ssh.ClientConfig{
		User:            user,
		Auth:            []ssh.AuthMethod{ssh.PublicKeys(signer)},
		HostKeyCallback: ssh.FixedHostKey(hostKey),
		// Ask for the pinned key's type; otherwise the server may present
		// another of its host keys and the pin would never match.
		HostKeyAlgorithms: []string{hostKey.Type()},
		Timeout:         20 * time.Second,
	})
	if err != nil {
		return nil, fmt.Errorf("connect to %s: %w", host, err)
	}
	client, err := sftp.NewClient(conn)
	if err != nil {
		conn.Close()
		return nil, fmt.Errorf("sftp: %w", err)
	}
	return &sftpConn{Client: client, ssh: conn}, nil
}

// knownHostKey reads the first key from a file of "host keytype base64" lines
// (ssh-keyscan output), so the publisher only talks to that exact server.
func knownHostKey(path string) (ssh.PublicKey, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("known hosts: %w", err)
	}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) >= 3 {
			line = fields[1] + " " + fields[2]
		}
		key, _, _, _, err := ssh.ParseAuthorizedKey([]byte(line))
		if err == nil {
			return key, nil
		}
	}
	return nil, fmt.Errorf("no host key in %s", path)
}

func uploadFile(c *sftpConn, local, remote string) error {
	data, err := os.ReadFile(local)
	if err != nil {
		return err
	}
	return uploadBytes(c, data, remote)
}

// uploadBytes writes to a temp name, then renames over the target, so readers
// only ever see complete files.
func uploadBytes(c *sftpConn, data []byte, remote string) error {
	tmp := path.Join(path.Dir(remote), "."+path.Base(remote)+".tmp")
	f, err := c.Create(tmp)
	if err != nil {
		return err
	}
	if _, err := io.Copy(f, bytes.NewReader(data)); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	_ = c.Chmod(tmp, 0o644)
	return c.PosixRename(tmp, remote)
}
