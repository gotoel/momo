package main

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	_ "image/jpeg"
	"image/png"
	"os"
	"path/filepath"

	xdraw "golang.org/x/image/draw"
)

// Images lives under the data dir:
//
//	originals/<file>   full source photo (EXIF orientation already applied)
//	cutouts/<key>.png  the first automatic cut (never modified)
//	edits/<key>.png    current image after editing (trimmed)
//	masks/<key>.png    edit mask in the editing frame (alpha channel = keep)
//	thumbs/<key>.png   small preview of the current image
type Images struct{ dir string }

const thumbSize = 256

func (im *Images) path(kind, name string) string { return filepath.Join(im.dir, kind, name) }

func (im *Images) ensureDirs() error {
	for _, d := range []string{"originals", "cutouts", "edits", "masks", "thumbs"} {
		if err := os.MkdirAll(filepath.Join(im.dir, d), 0o755); err != nil {
			return err
		}
	}
	return nil
}

func loadImage(path string) (image.Image, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	img, _, err := image.Decode(f)
	return img, err
}

func toNRGBA(src image.Image) *image.NRGBA {
	if n, ok := src.(*image.NRGBA); ok && n.Rect.Min == (image.Point{}) {
		return n
	}
	b := src.Bounds()
	dst := image.NewNRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	draw.Draw(dst, dst.Bounds(), src, b.Min, draw.Src)
	return dst
}

var pngEncoder = png.Encoder{CompressionLevel: png.BestSpeed}

func savePNG(path string, img image.Image) error {
	var buf bytes.Buffer
	if err := pngEncoder.Encode(&buf, img); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, buf.Bytes(), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// currentPath is the file that represents the sticker right now.
func (im *Images) currentPath(st *Sticker) string {
	if st.Edited {
		return im.path("edits", st.Key+".png")
	}
	return im.path("cutouts", st.Key+".png")
}

// sourcePath is the full-colour image the editor paints from: the original
// photo when we have one aligned, otherwise the cutout itself.
func (im *Images) sourcePath(st *Sticker) string {
	if st.HasOriginal {
		return im.path("originals", st.Original)
	}
	return im.path("cutouts", st.Key+".png")
}

// mask returns the current keep-mask in the source frame. Unedited stickers
// get one built from the cutout's alpha placed at its crop offset.
func (im *Images) mask(st *Sticker) (*image.NRGBA, error) {
	if st.Edited {
		if m, err := loadImage(im.path("masks", st.Key+".png")); err == nil {
			return toNRGBA(m), nil
		}
	}
	src, err := loadImage(im.sourcePath(st))
	if err != nil {
		return nil, err
	}
	cut, err := loadImage(im.path("cutouts", st.Key+".png"))
	if err != nil {
		return nil, err
	}
	sb := src.Bounds()
	m := image.NewNRGBA(image.Rect(0, 0, sb.Dx(), sb.Dy()))
	c := toNRGBA(cut)
	ox, oy := 0, 0
	if st.HasOriginal {
		ox, oy = st.CropX, st.CropY
	}
	for y := 0; y < c.Rect.Dy(); y++ {
		for x := 0; x < c.Rect.Dx(); x++ {
			a := c.Pix[y*c.Stride+x*4+3]
			if a == 0 {
				continue
			}
			mx, my := x+ox, y+oy
			if mx < 0 || my < 0 || mx >= sb.Dx() || my >= sb.Dy() {
				continue
			}
			m.SetNRGBA(mx, my, color.NRGBA{255, 255, 255, a})
		}
	}
	return m, nil
}

// applyMask renders source × mask, trims it to the visible area and saves it
// as the sticker's current image, along with the mask itself.
func (im *Images) applyMask(st *Sticker, maskPNG []byte) error {
	mi, err := png.Decode(bytes.NewReader(maskPNG))
	if err != nil {
		return fmt.Errorf("mask: %w", err)
	}
	mask := toNRGBA(mi)
	srcImg, err := loadImage(im.sourcePath(st))
	if err != nil {
		return err
	}
	src := toNRGBA(srcImg)
	if mask.Rect.Dx() != src.Rect.Dx() || mask.Rect.Dy() != src.Rect.Dy() {
		return fmt.Errorf("mask is %dx%d, source is %dx%d", mask.Rect.Dx(), mask.Rect.Dy(), src.Rect.Dx(), src.Rect.Dy())
	}

	out := image.NewNRGBA(src.Rect)
	minX, minY, maxX, maxY := src.Rect.Dx(), src.Rect.Dy(), -1, -1
	for y := 0; y < src.Rect.Dy(); y++ {
		for x := 0; x < src.Rect.Dx(); x++ {
			i := y*src.Stride + x*4
			a := uint16(mask.Pix[y*mask.Stride+x*4+3]) * uint16(src.Pix[i+3]) / 255
			if a == 0 {
				continue
			}
			copy(out.Pix[i:i+3], src.Pix[i:i+3])
			out.Pix[i+3] = uint8(a)
			if a > 8 {
				minX, minY = min(minX, x), min(minY, y)
				maxX, maxY = max(maxX, x), max(maxY, y)
			}
		}
	}
	if maxX < 0 {
		return errors.New("mask erases everything")
	}
	trimmed := out.SubImage(image.Rect(minX, minY, maxX+1, maxY+1))
	if err := savePNG(im.path("masks", st.Key+".png"), mask); err != nil {
		return err
	}
	if err := savePNG(im.path("edits", st.Key+".png"), toNRGBA(trimmed)); err != nil {
		return err
	}
	return im.makeThumb(im.path("edits", st.Key+".png"), st.Key)
}

func (im *Images) revert(st *Sticker) error {
	for _, p := range []string{im.path("edits", st.Key+".png"), im.path("masks", st.Key+".png")} {
		if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return im.makeThumb(im.path("cutouts", st.Key+".png"), st.Key)
}

func (im *Images) makeThumb(srcPath, key string) error {
	src, err := loadImage(srcPath)
	if err != nil {
		return err
	}
	b := src.Bounds()
	scale := float64(thumbSize) / float64(max(b.Dx(), b.Dy()))
	if scale > 1 {
		scale = 1
	}
	w, h := max(1, int(float64(b.Dx())*scale)), max(1, int(float64(b.Dy())*scale))
	dst := image.NewNRGBA(image.Rect(0, 0, w, h))
	xdraw.CatmullRom.Scale(dst, dst.Bounds(), src, b, xdraw.Over, nil)
	return savePNG(im.path("thumbs", key+".png"), dst)
}

// thumbPath returns the thumbnail, generating it on first request.
func (im *Images) thumbPath(st *Sticker) (string, error) {
	p := im.path("thumbs", st.Key+".png")
	if _, err := os.Stat(p); err == nil {
		return p, nil
	}
	return p, im.makeThumb(im.currentPath(st), st.Key)
}
