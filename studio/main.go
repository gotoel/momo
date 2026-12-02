// Sticker Studio: a small private web app for curating Momo's sticker packs.
// Toggle stickers on/off, tag them, and clean up cutouts in a brush editor.
// Meant to run on the NAS and be reachable only over Tailscale.
package main

import (
	"database/sql"
	"embed"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sync"
)

//go:embed web
var webFS embed.FS

type Server struct {
	store *Store
	img   *Images
	cut   *Cutter
	pub   *Publisher
	mu    sync.Mutex // serialises image writes
}

func main() {
	addr := flag.String("addr", envOr("STUDIO_ADDR", ":8787"), "listen address")
	dataDir := flag.String("data", envOr("STUDIO_DATA", "data"), "data directory")
	importPath := flag.String("import", "", "import a seed JSON file, then exit")
	rembgURL := flag.String("rembg", envOr("REMBG_URL", ""), "rembg server URL for automatic cutouts")
	rembgModel := flag.String("rembg-model", envOr("REMBG_MODEL", "u2net"), "rembg model")
	flag.Parse()

	img := &Images{dir: *dataDir}
	if err := img.ensureDirs(); err != nil {
		log.Fatal(err)
	}
	store, err := openStore(filepath.Join(*dataDir, "studio.db"))
	if err != nil {
		log.Fatal(err)
	}

	if *importPath != "" {
		n, err := store.importSeed(*importPath)
		if err != nil {
			log.Fatal(err)
		}
		log.Printf("imported %d new stickers", n)
		return
	}

	pub := &Publisher{cfg: PublishConfig{
		Target:     envOr("PUBLISH_TARGET", ""),
		KeyFile:    envOr("PUBLISH_KEY", filepath.Join(*dataDir, "publish", "id_ed25519")),
		KnownHosts: envOr("PUBLISH_KNOWN_HOSTS", filepath.Join(*dataDir, "publish", "known_hosts")),
		PublicURL:  envOr("PUBLIC_URL", ""),
	}}
	s := &Server{store: store, img: img, cut: newCutter(*rembgURL, *rembgModel), pub: pub}
	go s.runCutter()
	log.Printf("Sticker Studio on %s (data: %s, cutter: %q model %s)", *addr, *dataDir, *rembgURL, *rembgModel)
	log.Fatal(http.ListenAndServe(*addr, s.routes()))
}

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func (s *Server) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/stickers", s.listStickers)
	mux.HandleFunc("PATCH /api/stickers/{key}", s.patchSticker)
	mux.HandleFunc("POST /api/bulk", s.bulk)
	mux.HandleFunc("GET /api/tags", s.tags)
	mux.HandleFunc("PUT /api/stickers/{key}/mask", s.putMask)
	mux.HandleFunc("DELETE /api/stickers/{key}/edit", s.revert)
	mux.HandleFunc("POST /api/upload", s.upload)
	mux.HandleFunc("POST /api/stickers/{key}/cut", s.recut)
	mux.HandleFunc("DELETE /api/stickers/{key}", s.deleteUpload)
	mux.HandleFunc("GET /api/publish", s.publishStatus)
	mux.HandleFunc("POST /api/publish", s.startPublish)
	mux.HandleFunc("GET /img/{key}/{kind}", s.image)

	// Embedded files have no modification time, so tell browsers to always
	// revalidate; otherwise an update can leave a stale UI cached.
	web, _ := fs.Sub(webFS, "web")
	files := http.FileServerFS(web)
	mux.Handle("GET /", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-cache")
		files.ServeHTTP(w, r)
	}))
	return mux
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, err error) {
	code := http.StatusInternalServerError
	if errors.Is(err, sql.ErrNoRows) {
		code = http.StatusNotFound
	}
	log.Printf("error: %v", err)
	http.Error(w, err.Error(), code)
}

func (s *Server) listStickers(w http.ResponseWriter, r *http.Request) {
	all, err := s.store.list()
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, all)
}

func (s *Server) patchSticker(w http.ResponseWriter, r *http.Request) {
	var p Patch
	if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	key := r.PathValue("key")
	if err := s.store.patch(key, p); err != nil {
		fail(w, err)
		return
	}
	st, err := s.store.get(key)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, st)
}

func (s *Server) bulk(w http.ResponseWriter, r *http.Request) {
	var b Bulk
	if err := json.NewDecoder(r.Body).Decode(&b); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if err := s.store.bulk(b); err != nil {
		fail(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) tags(w http.ResponseWriter, r *http.Request) {
	t, err := s.store.tagCounts()
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, t)
}

func (s *Server) putMask(w http.ResponseWriter, r *http.Request) {
	st, err := s.store.get(r.PathValue("key"))
	if err != nil {
		fail(w, err)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 64<<20))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.img.applyMask(st, body); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if err := s.store.setEdited(st.Key, true); err != nil {
		fail(w, err)
		return
	}
	st, _ = s.store.get(st.Key)
	writeJSON(w, st)
}

func (s *Server) revert(w http.ResponseWriter, r *http.Request) {
	st, err := s.store.get(r.PathValue("key"))
	if err != nil {
		fail(w, err)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.img.revert(st); err != nil {
		fail(w, err)
		return
	}
	if err := s.store.setEdited(st.Key, false); err != nil {
		fail(w, err)
		return
	}
	st, _ = s.store.get(st.Key)
	writeJSON(w, st)
}

// image serves /img/{key}/{thumb|current|source|mask}. URLs carry ?v=<rev>,
// so responses can be cached hard; a new rev means a new URL.
func (s *Server) image(w http.ResponseWriter, r *http.Request) {
	st, err := s.store.get(r.PathValue("key"))
	if err != nil {
		fail(w, err)
		return
	}
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	switch r.PathValue("kind") {
	case "thumb":
		p, err := s.img.thumbPath(st)
		if err != nil {
			fail(w, err)
			return
		}
		http.ServeFile(w, r, p)
	case "current":
		http.ServeFile(w, r, s.img.currentPath(st))
	case "source":
		http.ServeFile(w, r, s.img.sourcePath(st))
	case "mask":
		m, err := s.img.mask(st)
		if err != nil {
			fail(w, err)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		_ = (&pngEncoder).Encode(w, m)
	default:
		http.NotFound(w, r)
	}
}
