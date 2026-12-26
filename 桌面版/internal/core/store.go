package core

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

// Local store: a plain SQLite database whose record bodies (every `json`
// payload and every preference value) are AES-256-GCM sealed under the
// database key, so the file on disk holds no readable client content.
// Table layout and workspace mapping are identical to the previous build.

const schemaSQL = `
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS clients(id TEXT PRIMARY KEY,name TEXT NOT NULL,dob TEXT,gender TEXT,status TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,client_id TEXT,date TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS appointments(id TEXT PRIMARY KEY,client_id TEXT,date TEXT,time TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,client_id TEXT,status TEXT,due TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS payments(id TEXT PRIMARY KEY,client_id TEXT,date TEXT,status TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS goals(id TEXT PRIMARY KEY,client_id TEXT,status TEXT,due TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS quick_notes(id TEXT PRIMARY KEY,client_id TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS session_templates(id TEXT PRIMARY KEY,name TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS referrals(id TEXT PRIMARY KEY,name TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS assessments(id TEXT PRIMARY KEY,client_id TEXT,date TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS waitlist(id TEXT PRIMARY KEY,name TEXT,status TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS risk_assessments(id TEXT PRIMARY KEY,client_id TEXT,date TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS therapy_groups(id TEXT PRIMARY KEY,name TEXT,status TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS form_templates(id TEXT PRIMARY KEY,name TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS form_records(id TEXT PRIMARY KEY,client_id TEXT,status TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS services(id TEXT PRIMARY KEY,name TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS supervisions(id TEXT PRIMARY KEY,date TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS trash_items(id TEXT PRIMARY KEY,deleted_at TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS client_files(id TEXT PRIMARY KEY,client_id TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bills(id TEXT PRIMARY KEY,client_id TEXT,status TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS statements(id TEXT PRIMARY KEY,client_id TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS credits(id TEXT PRIMARY KEY,client_id TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS measure_assignments(id TEXT PRIMARY KEY,client_id TEXT,status TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS recent_views(id TEXT PRIMARY KEY,client_id TEXT,viewed_at TEXT,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS treatment_plans(client_id TEXT PRIMARY KEY,updated_at TEXT,json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY CHECK(id=1),json TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS preferences(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,username TEXT UNIQUE NOT NULL,display_name TEXT NOT NULL,password_hash TEXT NOT NULL,salt TEXT NOT NULL,role TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT,ts TEXT NOT NULL,user_id TEXT,username TEXT,action TEXT NOT NULL,object_type TEXT,object_id TEXT,result TEXT NOT NULL,detail TEXT,prev_hash TEXT NOT NULL,entry_hash TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts DESC);
`

type tableMap struct {
	Key    string
	Table  string
	Extras []string
}

// workspaceMapping mirrors the previous build's replace_workspace mapping.
var workspaceMapping = []tableMap{
	{"sessions", "sessions", []string{"client_id", "date"}},
	{"events", "appointments", []string{"client_id", "date", "time"}},
	{"tasks", "tasks", []string{"client_id", "status", "due"}},
	{"finance", "payments", []string{"client_id", "date", "status"}},
	{"goals", "goals", []string{"client_id", "status", "due"}},
	{"quickNotes", "quick_notes", []string{"client_id"}},
	{"templates", "session_templates", []string{"name"}},
	{"referrals", "referrals", []string{"name"}},
	{"assessments", "assessments", []string{"client_id", "date"}},
	{"waitlist", "waitlist", []string{"name", "status"}},
	{"riskAssessments", "risk_assessments", []string{"client_id", "date"}},
	{"groups", "therapy_groups", []string{"name", "status"}},
	{"forms", "form_templates", []string{"name"}},
	{"formRecords", "form_records", []string{"client_id", "status"}},
	{"services", "services", []string{"name"}},
	{"supervisions", "supervisions", []string{"date"}},
	{"trash", "trash_items", []string{"deleted_at"}},
	{"clientFiles", "client_files", []string{"client_id"}},
	{"bills", "bills", []string{"client_id", "status"}},
	{"statements", "statements", []string{"client_id"}},
	{"credits", "credits", []string{"client_id"}},
	{"measureAssignments", "measure_assignments", []string{"client_id", "status"}},
	{"recent", "recent_views", []string{"client_id", "viewed_at"}},
}

func NowRFC3339() string {
	return time.Now().UTC().Format("2006-01-02T15:04:05.999999999Z07:00")
}

func NowMillis() int64 {
	return time.Now().UnixMilli()
}

type Store struct {
	db  *sql.DB
	key []byte
}

func OpenStore(path string, key []byte) (*Store, error) {
	dsn := "file:" + filepath.ToSlash(path) + "?_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)&_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	var n int
	if err := db.QueryRow("SELECT count(*) FROM sqlite_master").Scan(&n); err != nil {
		db.Close()
		return nil, errors.New("数据库密码或文件无效。")
	}
	if _, err := db.Exec(schemaSQL); err != nil {
		db.Close()
		return nil, err
	}
	s := &Store{db: db, key: key}
	if err := s.migrateUpdatedAt(); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) Close() {
	if s.db != nil {
		s.db.Close()
		s.db = nil
	}
}

func (s *Store) DB() *sql.DB { return s.db }

// migrateUpdatedAt adds the updated_at column to any mapped table that
// lacks it, so databases created by older builds repair themselves.
func (s *Store) migrateUpdatedAt() error {
	tables := []string{"clients", "treatment_plans"}
	for _, m := range workspaceMapping {
		tables = append(tables, m.Table)
	}
	for _, t := range tables {
		rows, err := s.db.Query(fmt.Sprintf("PRAGMA table_info(%s)", t))
		if err != nil {
			return err
		}
		has := false
		for rows.Next() {
			var cid int
			var name, typ string
			var notNull, pk int
			var dflt any
			if err := rows.Scan(&cid, &name, &typ, &notNull, &dflt, &pk); err != nil {
				rows.Close()
				return err
			}
			if name == "updated_at" {
				has = true
			}
		}
		rows.Close()
		if !has {
			if _, err := s.db.Exec(fmt.Sprintf("ALTER TABLE %s ADD COLUMN updated_at TEXT", t)); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *Store) encrypt(plain []byte) (string, error) {
	return EncryptBlob(s.key, plain)
}

func (s *Store) allJSON(table string) ([]json.RawMessage, error) {
	rows, err := s.db.Query(fmt.Sprintf("SELECT json FROM %s", table))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []json.RawMessage{}
	for rows.Next() {
		var stored string
		if err := rows.Scan(&stored); err != nil {
			continue
		}
		plain, err := DecryptBlob(s.key, stored)
		if err != nil || !json.Valid(plain) {
			continue
		}
		out = append(out, json.RawMessage(plain))
	}
	return out, nil
}

// Workspace assembles the full workspace snapshot, same shape as the
// previous build's db_get_state payload.
func (s *Store) Workspace() (map[string]json.RawMessage, error) {
	out := map[string]json.RawMessage{}
	clients, err := s.allJSON("clients")
	if err != nil {
		return nil, err
	}
	out["clients"] = mustMarshal(clients)
	for _, m := range workspaceMapping {
		items, err := s.allJSON(m.Table)
		if err != nil {
			return nil, err
		}
		out[m.Key] = mustMarshal(items)
	}
	settings := json.RawMessage("{}")
	var stored string
	err = s.db.QueryRow("SELECT json FROM settings WHERE id=1").Scan(&stored)
	if err == nil {
		if plain, derr := DecryptBlob(s.key, stored); derr == nil && json.Valid(plain) {
			settings = json.RawMessage(plain)
		}
	}
	out["settings"] = settings
	return out, nil
}

func mustMarshal(v any) json.RawMessage {
	b, err := json.Marshal(v)
	if err != nil {
		return json.RawMessage("[]")
	}
	if string(b) == "null" {
		return json.RawMessage("[]")
	}
	return json.RawMessage(b)
}

func colVal(v any) any {
	switch t := v.(type) {
	case nil:
		return nil
	case string:
		return t
	default:
		b, err := json.Marshal(t)
		if err != nil {
			return nil
		}
		return string(b)
	}
}

func extraVal(obj map[string]any, col string) any {
	switch col {
	case "client_id":
		if v, ok := obj["clientId"].(string); ok && v != "" {
			return v
		}
		return nil
	case "viewed_at":
		return colVal(obj["time"])
	default:
		base := strings.TrimSuffix(col, "_id")
		if v, ok := obj[base]; ok {
			return colVal(v)
		}
		return colVal(obj[col])
	}
}

func (s *Store) insertJSON(tx *sql.Tx, table string, obj map[string]any, extras []string) error {
	id, _ := obj["id"].(string)
	cols := []string{"id"}
	vals := []any{id}
	for _, col := range extras {
		cols = append(cols, col)
		// Index columns are sealed too: nothing readable may sit in the
		// file outside an encrypted payload.
		raw := extraVal(obj, col)
		if raw == nil {
			vals = append(vals, nil)
			continue
		}
		enc, err := s.encrypt([]byte(raw.(string)))
		if err != nil {
			return err
		}
		vals = append(vals, enc)
	}
	cols = append(cols, "updated_at")
	vals = append(vals, NowRFC3339())
	plain, err := json.Marshal(obj)
	if err != nil {
		return err
	}
	enc, err := s.encrypt(plain)
	if err != nil {
		return err
	}
	cols = append(cols, "json")
	vals = append(vals, enc)
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(cols)), ",")
	_, err = tx.Exec(fmt.Sprintf("INSERT INTO %s(%s) VALUES(%s)", table, strings.Join(cols, ","), placeholders), vals...)
	return err
}

// ReplaceWorkspace rewrites all business tables from a workspace snapshot.
func (s *Store) ReplaceWorkspace(x map[string]any) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	const deletes = `DELETE FROM sessions;DELETE FROM appointments;DELETE FROM tasks;DELETE FROM payments;DELETE FROM goals;DELETE FROM quick_notes;DELETE FROM session_templates;DELETE FROM referrals;DELETE FROM assessments;DELETE FROM waitlist;DELETE FROM risk_assessments;DELETE FROM therapy_groups;DELETE FROM form_templates;DELETE FROM form_records;DELETE FROM services;DELETE FROM supervisions;DELETE FROM trash_items;DELETE FROM client_files;DELETE FROM bills;DELETE FROM statements;DELETE FROM credits;DELETE FROM measure_assignments;DELETE FROM recent_views;DELETE FROM treatment_plans;DELETE FROM clients;DELETE FROM settings;`
	if _, err := tx.Exec(deletes); err != nil {
		return err
	}
	asArray := func(key string) []any {
		if a, ok := x[key].([]any); ok {
			return a
		}
		return nil
	}
	asObj := func(v any) map[string]any {
		if m, ok := v.(map[string]any); ok {
			return m
		}
		return map[string]any{}
	}
	for _, item := range asArray("clients") {
		o := asObj(item)
		if err := s.insertJSON(tx, "clients", o, []string{"name", "dob", "gender", "status"}); err != nil {
			return err
		}
		if plan, ok := o["plan"].(map[string]any); ok && len(plan) > 0 {
			plain, err := json.Marshal(plan)
			if err != nil {
				return err
			}
			enc, err := s.encrypt(plain)
			if err != nil {
				return err
			}
			id, _ := o["id"].(string)
			if _, err := tx.Exec("INSERT INTO treatment_plans(client_id,updated_at,json) VALUES(?,?,?)", id, NowRFC3339(), enc); err != nil {
				return err
			}
		}
	}
	for _, m := range workspaceMapping {
		for _, item := range asArray(m.Key) {
			if err := s.insertJSON(tx, m.Table, asObj(item), m.Extras); err != nil {
				return err
			}
		}
	}
	settings := x["settings"]
	if settings == nil {
		settings = map[string]any{}
	}
	plain, err := json.Marshal(settings)
	if err != nil {
		return err
	}
	enc, err := s.encrypt(plain)
	if err != nil {
		return err
	}
	if _, err := tx.Exec("INSERT INTO settings(id,json,updated_at) VALUES(1,?,?)", enc, NowRFC3339()); err != nil {
		return err
	}
	return tx.Commit()
}

// ----- preferences -----

func (s *Store) ListPrefs() (map[string]string, error) {
	rows, err := s.db.Query("SELECT key,value FROM preferences")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		plain, err := DecryptBlob(s.key, v)
		if err != nil {
			continue
		}
		out[k] = string(plain)
	}
	return out, nil
}

func (s *Store) GetPref(key string) (*string, error) {
	var v string
	err := s.db.QueryRow("SELECT value FROM preferences WHERE key=?", key).Scan(&v)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	plain, err := DecryptBlob(s.key, v)
	if err != nil {
		return nil, err
	}
	str := string(plain)
	return &str, nil
}

func (s *Store) SetPref(key, val string) error {
	enc, err := s.encrypt([]byte(val))
	if err != nil {
		return err
	}
	_, err = s.db.Exec("INSERT INTO preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key, enc)
	return err
}

func (s *Store) RemovePref(key string) error {
	_, err := s.db.Exec("DELETE FROM preferences WHERE key=?", key)
	return err
}

// ----- users -----

type UserRow struct {
	ID           string
	Username     string
	DisplayName  string
	Role         string
	Active       bool
	PasswordHash string
	Salt         string
	CreatedAt    string
	UpdatedAt    string
}

func scanUserRow(sc interface{ Scan(...any) error }) (*UserRow, error) {
	var u UserRow
	var active int
	if err := sc.Scan(&u.ID, &u.Username, &u.DisplayName, &u.Role, &active, &u.PasswordHash, &u.Salt, &u.CreatedAt, &u.UpdatedAt); err != nil {
		return nil, err
	}
	u.Active = active == 1
	return &u, nil
}

const userCols = "id,username,display_name,role,active,password_hash,salt,created_at,updated_at"

func (s *Store) GetUserByID(id string) (*UserRow, error) {
	return scanUserRow(s.db.QueryRow("SELECT "+userCols+" FROM users WHERE id=?", id))
}

func (s *Store) InsertUser(u *UserRow) error {
	active := 0
	if u.Active {
		active = 1
	}
	_, err := s.db.Exec("INSERT INTO users(id,username,display_name,role,active,password_hash,salt,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
		u.ID, u.Username, u.DisplayName, u.Role, active, u.PasswordHash, u.Salt, u.CreatedAt, u.UpdatedAt)
	return err
}

func (s *Store) ListUsers() ([]map[string]any, error) {
	rows, err := s.db.Query("SELECT id,username,display_name,role,active,created_at,updated_at FROM users ORDER BY created_at")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var id, username, displayName, role, createdAt, updatedAt string
		var active int
		if err := rows.Scan(&id, &username, &displayName, &role, &active, &createdAt, &updatedAt); err != nil {
			return nil, err
		}
		out = append(out, map[string]any{
			"id": id, "username": username, "display_name": displayName, "role": role,
			"active": active == 1, "created_at": createdAt, "updated_at": updatedAt,
		})
	}
	return out, nil
}

func (s *Store) SetUserActive(id string, active bool) error {
	v := 0
	if active {
		v = 1
	}
	_, err := s.db.Exec("UPDATE users SET active=?,updated_at=? WHERE id=?", v, NowRFC3339(), id)
	return err
}

func (s *Store) UserRole(id string) (string, bool, error) {
	var role string
	err := s.db.QueryRow("SELECT role FROM users WHERE id=?", id).Scan(&role)
	if err == sql.ErrNoRows {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return role, true, nil
}

func (s *Store) CountActiveAdmins() (int, error) {
	var n int
	err := s.db.QueryRow("SELECT COUNT(*) FROM users WHERE role='管理员' AND active=1").Scan(&n)
	return n, err
}

func (s *Store) UpdateUserPassword(id, passwordHash, saltHex string) error {
	_, err := s.db.Exec("UPDATE users SET password_hash=?,salt=?,updated_at=? WHERE id=?", passwordHash, saltHex, NowRFC3339(), id)
	return err
}

func (s *Store) GetUserCredentials(id string) (hash, salt string, err error) {
	err = s.db.QueryRow("SELECT password_hash,salt FROM users WHERE id=?", id).Scan(&hash, &salt)
	return hash, salt, err
}
