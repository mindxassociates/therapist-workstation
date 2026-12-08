package core

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// Data locations match the previous desktop build exactly, so an existing
// installation's Data/Backups folders (and its access.json) are reused:
//   - portable mode: a "portable.mode" marker beside the executable (or
//     beside the .app bundle on macOS) puts Data/ + Backups/ next to it;
//   - otherwise the per-user local data directory for the app identifier.

const Identifier = "us.mindx.therapistworkstation"

type Paths struct {
	Base    string
	Data    string
	Backups string
	DB      string
	Access  string
}

func portableBase(exe string) (string, bool) {
	exeDir := filepath.Dir(exe)
	if fileExists(filepath.Join(exeDir, "portable.mode")) {
		return exeDir, true
	}
	if filepath.Base(exeDir) == "MacOS" {
		// exe: <folder>/<App>.app/Contents/MacOS/<binary>
		if folder := filepath.Dir(filepath.Dir(filepath.Dir(exeDir))); fileExists(filepath.Join(folder, "portable.mode")) {
			return folder, true
		}
	}
	return "", false
}

func localDataBase() (string, error) {
	switch runtime.GOOS {
	case "windows":
		base := os.Getenv("LOCALAPPDATA")
		if base == "" {
			cfg, err := os.UserConfigDir()
			if err != nil {
				return "", err
			}
			base = cfg
		}
		return filepath.Join(base, Identifier), nil
	case "darwin":
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		return filepath.Join(home, "Library", "Application Support", Identifier), nil
	default:
		base := os.Getenv("XDG_DATA_HOME")
		if base == "" {
			home, err := os.UserHomeDir()
			if err != nil {
				return "", err
			}
			base = filepath.Join(home, ".local", "share")
		}
		return filepath.Join(base, Identifier), nil
	}
}

// MakePaths creates the Data/Backups layout under a base directory.
func MakePaths(base string) (*Paths, error) {
	return makePaths(base)
}

func makePaths(base string) (*Paths, error) {
	p := &Paths{
		Base:    base,
		Data:    filepath.Join(base, "Data"),
		Backups: filepath.Join(base, "Backups"),
	}
	p.DB = filepath.Join(p.Data, "workspace.db")
	p.Access = filepath.Join(p.Data, "access.json")
	if err := os.MkdirAll(p.Data, 0o755); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(p.Backups, 0o755); err != nil {
		return nil, err
	}
	return p, nil
}

// ResolvePaths applies the portable-mode rules, falling back to the
// standard per-user location when a portable location is not writable.
func ResolvePaths() (*Paths, error) {
	exe, err := os.Executable()
	if err == nil {
		if base, ok := portableBase(exe); ok {
			if p, err := makePaths(base); err == nil {
				return p, nil
			}
		} else if strings.TrimSpace(os.Getenv("THERAPIST_WORKSTATION_PORTABLE")) == "1" {
			if p, err := makePaths(filepath.Dir(exe)); err == nil {
				return p, nil
			}
		}
	}
	base, err := localDataBase()
	if err != nil {
		return nil, err
	}
	return makePaths(base)
}

func (p *Paths) PortableMode() bool {
	return fileExists(filepath.Join(p.Base, "portable.mode"))
}

func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// IsSQLiteFile reports whether the file starts with the plain SQLite
// header. A database written by the previous (SQLCipher) build does not,
// which is how the legacy migration detects it.
func IsSQLiteFile(path string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	buf := make([]byte, 16)
	if _, err := f.Read(buf); err != nil {
		return false
	}
	return string(buf) == "SQLite format 3\x00"
}

func FileSize(path string) int64 {
	if fi, err := os.Stat(path); err == nil {
		return fi.Size()
	}
	return 0
}
