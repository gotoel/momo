package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"image"
	"image/png"
	"io"
	"log"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	_ "golang.org/x/image/webp" // accept WebP uploads
)

// Cutter turns originals into cutouts by calling a rembg server, one image at
// a time (the model is memory-hungry), from a queue.
type Cutter struct {
	url    string // rembg base URL, e.g. http://rembg:7000
	model  string
	client *http.Client
	queue  chan string
}

func newCutter(url, model string) *Cutter {
	return &Cutter{
		url:    strings.TrimRight(url, "/"),
		model:  model,
		client: &http.Client{Timeout: 5 * time.Minute},
		queue:  make(chan string, 4096),
	}
}

// enqueue schedules a cut. Never blocks the request that calls it.
func (s *Server) enqueue(key string) {
	if err := s.store.setStatus(key, StatusQueued, ""); err != nil {
		log.Printf("enqueue %s: %v", key, err)
		return
	}
	select {
	case s.cut.queue <- key:
	default:
		_ = s.store.setStatus(key, StatusFailed, "queue full, try again")
	}
}

// runCutter processes the queue forever. Unfinished cuts from before a
// restart are picked up first.
func (s *Server) runCutter() {
	if keys, err := s.store.unfinished(); err == nil {
		for _, k := range keys {
			s.cut.queue <- k
		}
	}
	for key := range s.cut.queue {
		start := time.Now()
		if err := s.cutOne(key); err != nil {
			log.Printf("cut %s failed: %v", key, err)
			_ = s.store.setStatus(key, StatusFailed, err.Error())
			continue
		}
		log.Printf("cut %s in %s", key, time.Since(start).Round(time.Millisecond))
	}
}

func (s *Server) cutOne(key string) error {
	st, err := s.store.get(key)
	if err != nil {
		return err
	}
	if !st.HasOriginal {
		return errors.New("no original photo to cut from")
	}
	_ = s.store.setStatus(key, StatusCutting, "")

	raw, err := os.ReadFile(s.img.path("originals", st.Original))
	if err != nil {
		return err
	}
	out, err := s.cut.remove(raw, st.Original)
	if err != nil {
		return err
	}
	cut, err := png.Decode(bytes.NewReader(out))
	if err != nil {
		return fmt.Errorf("cutter returned an unreadable image: %w", err)
	}
	full := toNRGBA(cut)

	// Trim to the subject; remember where the trimmed cut sits in the photo.
	box := alphaBounds(full, 8)
	if box.Empty() {
		return errors.New("no subject found in this photo")
	}
	trimmed := toNRGBA(full.SubImage(box))

	s.mu.Lock()
	defer s.mu.Unlock()
	// Re-cutting a gBot sticker: keep gBot's cut once, as a fallback.
	cutPath := s.img.path("cutouts", key+".png")
	if st.Source == "gbot" {
		backup := s.img.path("cutouts", key+".gbot.png")
		if _, err := os.Stat(backup); errors.Is(err, os.ErrNotExist) {
			if b, err := os.ReadFile(cutPath); err == nil {
				_ = os.WriteFile(backup, b, 0o644)
			}
		}
	}
	if err := savePNG(cutPath, trimmed); err != nil {
		return err
	}
	for _, p := range []string{s.img.path("edits", key+".png"), s.img.path("masks", key+".png")} {
		_ = os.Remove(p)
	}
	if err := s.img.makeThumb(cutPath, key); err != nil {
		return err
	}
	return s.store.setCut(key, box.Min.X, box.Min.Y)
}

// remove sends one image to rembg and returns the cutout PNG (full size).
func (c *Cutter) remove(img []byte, name string) ([]byte, error) {
	if c.url == "" {
		return nil, errors.New("no cutter configured (set REMBG_URL)")
	}
	var body bytes.Buffer
	w := multipart.NewWriter(&body)
	fw, err := w.CreateFormFile("file", filepath.Base(name))
	if err != nil {
		return nil, err
	}
	if _, err := fw.Write(img); err != nil {
		return nil, err
	}
	_ = w.WriteField("model", c.model)
	if err := w.Close(); err != nil {
		return nil, err
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.url+"/api/remove", &body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", w.FormDataContentType())

	// The model loads lazily, and the cutter may still be starting: retry a
	// few times on connection errors.
	var resp *http.Response
	for attempt := 0; ; attempt++ {
		resp, err = c.client.Do(req)
		if err == nil || attempt == 5 {
			break
		}
		time.Sleep(time.Duration(attempt+1) * 3 * time.Second)
		req.Body = io.NopCloser(bytes.NewReader(body.Bytes()))
	}
	if err != nil {
		return nil, fmt.Errorf("cutter unreachable: %w", err)
	}
	defer resp.Body.Close()
	out, err := io.ReadAll(io.LimitReader(resp.Body, 256<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("cutter error %d: %s", resp.StatusCode, strings.TrimSpace(string(out[:min(len(out), 200)])))
	}
	return out, nil
}

func alphaBounds(m *image.NRGBA, threshold uint8) image.Rectangle {
	minX, minY, maxX, maxY := m.Rect.Dx(), m.Rect.Dy(), -1, -1
	for y := 0; y < m.Rect.Dy(); y++ {
		row := m.Pix[y*m.Stride:]
		for x := 0; x < m.Rect.Dx(); x++ {
			if row[x*4+3] > threshold {
				minX, minY = min(minX, x), min(minY, y)
				maxX, maxY = max(maxX, x), max(maxY, y)
			}
		}
	}
	if maxX < 0 {
		return image.Rectangle{}
	}
	return image.Rect(minX, minY, maxX+1, maxY+1)
}

// ── Upload ──────────────────────────────────────────────────────────────────

const maxUploadBytes = 40 << 20 // per file

func newKey() string {
	b := make([]byte, 3)
	_, _ = rand.Read(b)
	return "u" + strconv.FormatInt(time.Now().UnixMilli(), 36) + hex.EncodeToString(b)
}

func labelFromName(name string) string {
	base := strings.TrimSuffix(filepath.Base(name), filepath.Ext(name))
	base = strings.NewReplacer("_", " ", "-", " ").Replace(base)
	if len(base) > 80 {
		base = base[:80]
	}
	// Phone/camera names ("IMG 2041", "image", "PXL 2026...") aren't labels.
	l := strings.ToLower(base)
	for _, p := range []string{"img", "image", "pxl", "dsc", "photo", "screenshot", "pasted"} {
		if strings.HasPrefix(l, p) {
			return ""
		}
	}
	return strings.TrimSpace(base)
}

// upload handles POST /api/upload (multipart, one or more "files").
// Each photo becomes a sticker that is off and tagged "new" until reviewed.
func (s *Server) upload(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseMultipartForm(32 << 20); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	extra := []string{}
	for _, t := range strings.Split(r.FormValue("tags"), ",") {
		if t = normTag(t); t != "" {
			extra = append(extra, t)
		}
	}

	var created []*Sticker
	var problems []string
	for _, fh := range r.MultipartForm.File["files"] {
		st, err := s.saveUpload(fh, extra)
		if err != nil {
			problems = append(problems, fmt.Sprintf("%s: %v", fh.Filename, err))
			continue
		}
		created = append(created, st)
		s.enqueue(st.Key)
	}
	writeJSON(w, map[string]any{"created": created, "problems": problems})
}

func (s *Server) saveUpload(fh *multipart.FileHeader, extraTags []string) (*Sticker, error) {
	if fh.Size > maxUploadBytes {
		return nil, fmt.Errorf("too large (%d MB, max %d MB)", fh.Size>>20, maxUploadBytes>>20)
	}
	f, err := fh.Open()
	if err != nil {
		return nil, err
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, maxUploadBytes+1))
	if err != nil {
		return nil, err
	}
	img, format, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, errors.New("not an image this server can read (use JPEG, PNG or WebP)")
	}

	key := newKey()
	var original string
	switch format {
	case "jpeg":
		// The browser already applied EXIF rotation and re-encoded, so the
		// bytes can be stored as they are.
		original = key + ".jpg"
		err = os.WriteFile(s.img.path("originals", original), raw, 0o644)
	default:
		original = key + ".png"
		err = savePNG(s.img.path("originals", original), img)
	}
	if err != nil {
		return nil, err
	}

	st := &Sticker{
		Key:      key,
		Source:   "upload",
		Label:    labelFromName(fh.Filename),
		Enabled:  false,
		Original: original,
		Tags:     append([]string{"new"}, extraTags...),
		Status:   StatusQueued,
	}
	if err := s.store.create(st); err != nil {
		return nil, err
	}
	return s.store.get(key)
}

// deleteUpload handles DELETE /api/stickers/{key} for uploaded stickers.
// gBot stickers can't be deleted here (they'd come back on the next sync);
// turn them off instead.
func (s *Server) deleteUpload(w http.ResponseWriter, r *http.Request) {
	st, err := s.store.get(r.PathValue("key"))
	if err != nil {
		fail(w, err)
		return
	}
	if st.Source != "upload" {
		http.Error(w, "only uploaded stickers can be deleted; turn this one off instead", http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := s.store.db.Exec(`DELETE FROM stickers WHERE key=?`, st.Key); err != nil {
		fail(w, err)
		return
	}
	for _, p := range []string{
		s.img.path("originals", st.Original),
		s.img.path("cutouts", st.Key+".png"),
		s.img.path("edits", st.Key+".png"),
		s.img.path("masks", st.Key+".png"),
		s.img.path("thumbs", st.Key+".png"),
	} {
		_ = os.Remove(p)
	}
	w.WriteHeader(http.StatusNoContent)
}

// recut handles POST /api/stickers/{key}/cut: retry a failed cut, or redo
// any sticker's automatic cut from its original photo.
func (s *Server) recut(w http.ResponseWriter, r *http.Request) {
	st, err := s.store.get(r.PathValue("key"))
	if err != nil {
		fail(w, err)
		return
	}
	if !st.HasOriginal {
		http.Error(w, "no original photo to cut from", http.StatusBadRequest)
		return
	}
	s.enqueue(st.Key)
	st, _ = s.store.get(st.Key)
	writeJSON(w, st)
}
