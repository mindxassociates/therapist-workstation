// Package bridge exposes the desktop backend to the web frontend through
// a single Dispatch method with the same command names, argument shapes
// and result shapes the frontend already uses. The frontend code is
// unchanged; a small injected shim maps its invoke calls here.
package bridge

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"therapistworkstation/internal/core"
)

// Platform abstracts the OS actions the commands need (open a folder in
// the file manager, open a URL in the browser). Implemented in main with
// the Wails runtime.
type Platform interface {
	OpenPath(dir string) error
	OpenURL(url string) error
	// PickFile shows the OS file-open dialog (native, outside the web
	// view) and returns the chosen path, or "" when the user cancels.
	PickFile(title string, pattern string) (string, error)
}

type Bridge struct {
	RT       *core.Runtime
	Platform Platform
}

func New(rt *core.Runtime, pf Platform) *Bridge {
	return &Bridge{RT: rt, Platform: pf}
}

func marshalResult(v any, err error) (string, error) {
	if err != nil {
		return "", err
	}
	b, merr := json.Marshal(v)
	if merr != nil {
		return "", merr
	}
	return string(b), nil
}

// Dispatch runs one frontend command. argsJSON is the JSON-encoded
// argument object (same shape the previous build received); the return
// value is the JSON-encoded result.
func (b *Bridge) Dispatch(cmd string, argsJSON string) (string, error) {
	b.RT.Mu.Lock()
	defer b.RT.Mu.Unlock()

	args := map[string]json.RawMessage{}
	if strings.TrimSpace(argsJSON) != "" {
		_ = json.Unmarshal([]byte(argsJSON), &args)
	}
	input := func(v any) error {
		raw, ok := args["input"]
		if !ok {
			return errors.New("missing input")
		}
		return json.Unmarshal(raw, v)
	}
	argStr := func(key string) (string, error) {
		raw, ok := args[key]
		if !ok {
			return "", errors.New("missing arg: " + key)
		}
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return "", err
		}
		return s, nil
	}

	switch cmd {
	case "startup_status":
		return marshalResult(b.RT.StartupStatus())
	case "startup_setup":
		var in core.SetupInput
		if err := input(&in); err != nil {
			return "", err
		}
		return marshalResult(b.RT.StartupSetup(in))
	case "startup_login":
		var in core.LoginInput
		if err := input(&in); err != nil {
			return "", err
		}
		return marshalResult(b.RT.StartupLogin(in))
	case "auth_status":
		return marshalResult(b.RT.AuthStatus(), nil)
	case "auth_lock":
		return marshalResult(b.RT.AuthLock())
	case "db_get_state":
		return marshalResult(b.RT.GetState())
	case "db_set_state":
		jsonStr, err := argStr("json")
		if err != nil {
			return "", err
		}
		return marshalResult(b.RT.SetState(jsonStr))
	case "db_list_prefs":
		return marshalResult(b.RT.ListPrefs())
	case "db_get_pref":
		key, err := argStr("key")
		if err != nil {
			return "", err
		}
		return marshalResult(b.RT.GetPref(key))
	case "db_set_pref":
		key, err := argStr("key")
		if err != nil {
			return "", err
		}
		val, err := argStr("val")
		if err != nil {
			return "", err
		}
		return marshalResult(b.RT.SetPref(key, val))
	case "db_remove_pref":
		key, err := argStr("key")
		if err != nil {
			return "", err
		}
		return marshalResult(b.RT.RemovePref(key))
	case "db_info":
		return marshalResult(b.RT.Info())
	case "db_backup":
		return marshalResult(b.RT.Backup())
	case "audit_list":
		var limit *int
		if raw, ok := args["limit"]; ok && string(raw) != "null" {
			var n int
			if err := json.Unmarshal(raw, &n); err == nil {
				limit = &n
			}
		}
		return marshalResult(b.RT.AuditList(limit))
	case "audit_event":
		var in core.AuditEventInput
		if err := input(&in); err != nil {
			return "", err
		}
		return marshalResult(b.RT.AuditEvent(in))
	case "audit_verify":
		return marshalResult(b.RT.AuditVerify())
	case "users_list":
		return marshalResult(b.RT.UsersList())
	case "users_create":
		var in core.CreateUserInput
		if err := input(&in); err != nil {
			return "", err
		}
		return marshalResult(b.RT.UsersCreate(in))
	case "users_set_active":
		var in core.ActiveInput
		if err := input(&in); err != nil {
			return "", err
		}
		return marshalResult(b.RT.UsersSetActive(in))
	case "change_password":
		var in core.ChangePasswordInput
		if err := input(&in); err != nil {
			return "", err
		}
		return marshalResult(b.RT.ChangePassword(in))
	case "open_path":
		kind, err := argStr("kind")
		if err != nil {
			return "", err
		}
		if err := b.RT.RequireUser(); err != nil {
			return "", err
		}
		p := b.RT.Paths()
		if p == nil {
			return "", errors.New("路径未初始化")
		}
		target := p.Data
		if kind == "backup" {
			target = p.Backups
		}
		if err := b.Platform.OpenPath(target); err != nil {
			return "", err
		}
		return marshalResult(true, nil)
	case "pick_file":
		var in struct {
			Title   string `json:"title"`
			Pattern string `json:"pattern"`
		}
		if err := input(&in); err != nil {
			return "", err
		}
		if err := b.RT.RequireUser(); err != nil {
			return "", err
		}
		path, err := b.Platform.PickFile(in.Title, in.Pattern)
		if err != nil {
			return "", err
		}
		if path == "" {
			return marshalResult(nil, nil)
		}
		info, err := os.Stat(path)
		if err != nil {
			return "", err
		}
		const maxPickBytes = 80 << 20
		if info.Size() > maxPickBytes {
			return "", errors.New("所选文件太大（超过 80 MB）。")
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return "", err
		}
		mime := mimeForExt(filepath.Ext(path))
		out := map[string]any{
			"name":    filepath.Base(path),
			"size":    info.Size(),
			"mime":    mime,
			"dataUrl": "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(data),
		}
		if len(data) <= 20<<20 && utf8.Valid(data) {
			out["text"] = string(data)
		}
		return marshalResult(out, nil)
	case "open_external":
		url, err := argStr("url")
		if err != nil {
			return "", err
		}
		if !strings.HasPrefix(url, "https://") && !strings.HasPrefix(url, "http://") {
			return "", errors.New("Blocked external URL")
		}
		if err := b.Platform.OpenURL(url); err != nil {
			return "", err
		}
		return marshalResult(true, nil)
	}
	return "", errors.New("unknown command: " + cmd)
}

func mimeForExt(ext string) string {
	switch strings.ToLower(ext) {
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".png":
		return "image/png"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".json":
		return "application/json"
	case ".csv":
		return "text/csv"
	case ".ics":
		return "text/calendar"
	case ".txt", ".md":
		return "text/plain"
	case ".pdf":
		return "application/pdf"
	default:
		return "application/octet-stream"
	}
}
