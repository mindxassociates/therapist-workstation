package core

import (
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type rustFixture struct {
	Password        string `json:"password"`
	SaltHex         string `json:"saltHex"`
	DBKeyHex        string `json:"dbKeyHex"`
	VerifierHex     string `json:"verifierHex"`
	PasswordHashHex string `json:"passwordHashHex"`
	WrappedNonceHex string `json:"wrappedNonceHex"`
	WrappedDataHex  string `json:"wrappedDataHex"`
}

func loadFixture(t *testing.T) rustFixture {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "rust_fixture.json"))
	if err != nil {
		t.Fatalf("fixture: %v", err)
	}
	var f rustFixture
	if err := json.Unmarshal(data, &f); err != nil {
		t.Fatalf("fixture parse: %v", err)
	}
	return f
}

// The fixture was produced with an independent implementation of the same
// algorithms (scrypt + HMAC-SHA256 + AES-256-GCM) used by the previous
// desktop build, so these assertions prove access.json compatibility.
func TestRustCryptoCompatibility(t *testing.T) {
	f := loadFixture(t)
	salt, _ := hex.DecodeString(f.SaltHex)

	ver, err := Verifier(f.Password, salt)
	if err != nil {
		t.Fatal(err)
	}
	if ver != f.VerifierHex {
		t.Fatalf("verifier mismatch:\n got %s\nwant %s", ver, f.VerifierHex)
	}
	hash, err := PasswordHash(f.Password, salt)
	if err != nil {
		t.Fatal(err)
	}
	if hash != f.PasswordHashHex {
		t.Fatalf("password hash mismatch")
	}
	key, err := UnwrapKey(WrappedKey{Nonce: f.WrappedNonceHex, Data: f.WrappedDataHex}, f.Password, salt)
	if err != nil {
		t.Fatalf("unwrap: %v", err)
	}
	if hex.EncodeToString(key) != f.DBKeyHex {
		t.Fatalf("unwrapped key mismatch")
	}
	if _, err := UnwrapKey(WrappedKey{Nonce: f.WrappedNonceHex, Data: f.WrappedDataHex}, "wrong password!", salt); err == nil {
		t.Fatalf("unwrap with wrong password should fail")
	}
	// Round-trip in the other direction.
	w, err := WrapKey(key, f.Password, salt)
	if err != nil {
		t.Fatal(err)
	}
	again, err := UnwrapKey(w, f.Password, salt)
	if err != nil || hex.EncodeToString(again) != f.DBKeyHex {
		t.Fatalf("wrap round-trip failed: %v", err)
	}
}

func TestAccessFileFormat(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "access.json")
	a := &AccessFile{Version: 2, Users: []AccessUser{{
		ID: "u1", Username: "admin", DisplayName: "管理员", Role: "管理员", Active: true,
		Salt: "00ff", Verifier: "ab12", WrappedKey: WrappedKey{Nonce: "n", Data: "d"},
	}}}
	if err := WriteAccess(path, a); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(path)
	for _, want := range []string{`"version"`, `"displayName"`, `"wrappedKey"`, `"nonce"`, `"data"`} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("access.json missing %s: %s", want, raw)
		}
	}
	back := ReadAccess(path)
	if len(back.Users) != 1 || back.Users[0].Username != "admin" || back.Users[0].WrappedKey.Data != "d" {
		t.Fatalf("access round-trip failed: %+v", back)
	}
	if got := ReadAccess(filepath.Join(dir, "missing.json")); len(got.Users) != 0 || got.Version != 2 {
		t.Fatalf("missing access file should yield empty v2: %+v", got)
	}
}

func openTestStore(t *testing.T) (*Store, string) {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "workspace.db")
	s, err := OpenStore(path, RandomBytes(32))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	return s, path
}

// Every table the workspace writer touches must carry updated_at plus its
// extras columns (the V3.15.2 save-failure class of bug).
func TestSchemaGuard(t *testing.T) {
	s, _ := openTestStore(t)
	defer s.Close()
	type need struct {
		table string
		cols  []string
	}
	needs := []need{{"clients", []string{"name", "dob", "gender", "status"}}}
	for _, m := range workspaceMapping {
		needs = append(needs, need{m.Table, m.Extras})
	}
	needs = append(needs, need{"treatment_plans", []string{"client_id"}})
	for _, n := range needs {
		rows, err := s.DB().Query("PRAGMA table_info(" + n.table + ")")
		if err != nil {
			t.Fatal(err)
		}
		have := map[string]bool{}
		for rows.Next() {
			var cid, notNull, pk int
			var name, typ string
			var dflt any
			if err := rows.Scan(&cid, &name, &typ, &notNull, &dflt, &pk); err != nil {
				t.Fatal(err)
			}
			have[name] = true
		}
		rows.Close()
		for _, col := range append([]string{"id", "json", "updated_at"}, n.cols...) {
			if col == "id" && n.table == "treatment_plans" {
				continue
			}
			if !have[col] {
				t.Fatalf("table %s missing column %s", n.table, col)
			}
		}
	}
}

func TestWorkspaceRoundTripAndEncryption(t *testing.T) {
	s, path := openTestStore(t)
	ws := map[string]any{
		"clients": []any{
			map[string]any{"id": "c1", "name": "张三（虚构）", "dob": "1990-01-01", "gender": "女", "status": "进行中",
				"plan": map[string]any{"goals": "改善睡眠"}},
			map[string]any{"id": "c2", "name": "李四（虚构）", "status": "已结案"},
		},
		"sessions": []any{
			map[string]any{"id": "s1", "clientId": "c1", "date": "2026-12-01", "note": "咨询记录内容"},
		},
		"events": []any{
			map[string]any{"id": "e1", "clientId": "c1", "date": "2026-12-09", "time": "10:00"},
		},
		"recent": []any{
			map[string]any{"id": "c1", "clientId": "c1", "time": "2026-12-08T10:00:00Z"},
		},
		"settings": map[string]any{"toolName": "心理咨询师工作台", "theme": "light"},
	}
	if err := s.ReplaceWorkspace(ws); err != nil {
		t.Fatalf("replace: %v", err)
	}
	back, err := s.Workspace()
	if err != nil {
		t.Fatal(err)
	}
	var clients []map[string]any
	if err := json.Unmarshal(back["clients"], &clients); err != nil || len(clients) != 2 || clients[0]["name"] != "张三（虚构）" {
		t.Fatalf("clients round-trip: %v %+v", err, clients)
	}
	var planCount int
	if err := s.DB().QueryRow("SELECT count(*) FROM treatment_plans WHERE client_id='c1'").Scan(&planCount); err != nil || planCount != 1 {
		t.Fatalf("treatment plan side-write: %v count=%d", err, planCount)
	}
	var recentViewedAtEnc string
	if err := s.DB().QueryRow("SELECT viewed_at FROM recent_views WHERE id='c1'").Scan(&recentViewedAtEnc); err != nil {
		t.Fatalf("recent viewed_at read: %v", err)
	}
	if plain, derr := DecryptBlob(s.key, recentViewedAtEnc); derr != nil || string(plain) != "2026-12-08T10:00:00Z" {
		t.Fatalf("recent viewed_at derivation: %v %q", derr, plain)
	}
	var settings map[string]any
	if err := json.Unmarshal(back["settings"], &settings); err != nil || settings["toolName"] != "心理咨询师工作台" {
		t.Fatalf("settings round-trip: %v", err)
	}
	// The raw file must not contain readable client content.
	s.Close()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "张三（虚构）") || strings.Contains(string(raw), "咨询记录内容") {
		t.Fatalf("database file leaks plaintext client content")
	}
}

func TestAuditChain(t *testing.T) {
	s, _ := openTestStore(t)
	defer s.Close()
	for _, a := range []string{"登录", "保存修改", "导出"} {
		if err := s.AppendAudit("u1", "admin", a, "工作台", "", "成功", "详情"); err != nil {
			t.Fatal(err)
		}
	}
	ok, err := s.VerifyAudit()
	if err != nil || !ok {
		t.Fatalf("verify should pass: ok=%v err=%v", ok, err)
	}
	if _, err := s.DB().Exec("UPDATE audit_log SET detail='篡改' WHERE id=2"); err != nil {
		t.Fatal(err)
	}
	ok, err = s.VerifyAudit()
	if err != nil || ok {
		t.Fatalf("verify should fail after tampering: ok=%v err=%v", ok, err)
	}
	list, err := s.ListAudit(2)
	if err != nil || len(list) != 2 || list[0]["action"] != "导出" {
		t.Fatalf("audit list: %v %+v", err, list)
	}
}

func TestPrefsEncrypted(t *testing.T) {
	s, _ := openTestStore(t)
	defer s.Close()
	if err := s.SetPref("uiLang", "zh"); err != nil {
		t.Fatal(err)
	}
	v, err := s.GetPref("uiLang")
	if err != nil || v == nil || *v != "zh" {
		t.Fatalf("pref round-trip: %v %v", err, v)
	}
	var rawVal string
	if err := s.DB().QueryRow("SELECT value FROM preferences WHERE key='uiLang'").Scan(&rawVal); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(rawVal, blobPrefix) {
		t.Fatalf("pref value not encrypted at rest: %q", rawVal)
	}
	all, err := s.ListPrefs()
	if err != nil || all["uiLang"] != "zh" {
		t.Fatalf("list prefs: %v %v", err, all)
	}
	if err := s.RemovePref("uiLang"); err != nil {
		t.Fatal(err)
	}
	v, _ = s.GetPref("uiLang")
	if v != nil {
		t.Fatalf("pref should be gone")
	}
}
