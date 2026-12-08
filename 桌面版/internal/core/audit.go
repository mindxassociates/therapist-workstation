package core

import (
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

// Append-only audit log with an HMAC-SHA256 hash chain, identical in
// construction to the previous build: the payload is
// ts|user_id|username|action|object_type|object_id|result|detail|prev_hash
// keyed by SHA256("audit-v2|" || database key).

func truncateRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}

func (s *Store) AppendAudit(userID, username, action, typ, id, result, detail string) error {
	var prev string
	err := s.db.QueryRow("SELECT entry_hash FROM audit_log ORDER BY id DESC LIMIT 1").Scan(&prev)
	if err == sql.ErrNoRows {
		prev = "GENESIS"
	} else if err != nil {
		return err
	}
	ts := NowRFC3339()
	payload := strings.Join([]string{ts, userID, username, action, typ, id, result, detail, prev}, "|")
	mac := hmac.New(sha256.New, AuditKey(s.key))
	mac.Write([]byte(payload))
	hash := hex.EncodeToString(mac.Sum(nil))
	_, err = s.db.Exec("INSERT INTO audit_log(ts,user_id,username,action,object_type,object_id,result,detail,prev_hash,entry_hash) VALUES(?,?,?,?,?,?,?,?,?,?)",
		ts, userID, username, action, typ, id, result, truncateRunes(detail, 1000), prev, hash)
	return err
}

func (s *Store) ListAudit(limit int) ([]map[string]any, error) {
	rows, err := s.db.Query("SELECT id,ts,username,action,object_type,object_id,result,detail FROM audit_log ORDER BY id DESC LIMIT ?", limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var id int64
		var ts, username, action, result string
		var typ, objID, detail sql.NullString
		if err := rows.Scan(&id, &ts, &username, &action, &typ, &objID, &result, &detail); err != nil {
			return nil, err
		}
		out = append(out, map[string]any{
			"id": id, "ts": ts, "username": username, "action": action,
			"object_type": nullStr(typ), "object_id": nullStr(objID),
			"result": result, "detail": nullStr(detail),
		})
	}
	return out, nil
}

func nullStr(v sql.NullString) any {
	if !v.Valid {
		return nil
	}
	return v.String
}

func (s *Store) VerifyAudit() (bool, error) {
	rows, err := s.db.Query("SELECT ts,user_id,username,action,object_type,object_id,result,detail,prev_hash,entry_hash FROM audit_log ORDER BY id")
	if err != nil {
		return false, err
	}
	defer rows.Close()
	prev := "GENESIS"
	key := AuditKey(s.key)
	for rows.Next() {
		var ts, username, action, result, prevHash, entryHash string
		var userID, typ, objID, detail sql.NullString
		if err := rows.Scan(&ts, &userID, &username, &action, &typ, &objID, &result, &detail, &prevHash, &entryHash); err != nil {
			return false, err
		}
		payload := strings.Join([]string{ts, userID.String, username, action, typ.String, objID.String, result, detail.String, prev}, "|")
		mac := hmac.New(sha256.New, key)
		mac.Write([]byte(payload))
		h := hex.EncodeToString(mac.Sum(nil))
		if prevHash != prev || entryHash != h {
			return false, nil
		}
		prev = entryHash
	}
	return true, nil
}

// ----- database file backups -----

func (s *Store) Checkpoint() {
	s.db.Exec("PRAGMA wal_checkpoint(TRUNCATE)")
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

// VerifyDBFile opens a copied database file and runs an integrity check.
func VerifyDBFile(path string) bool {
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(path)+"?mode=ro")
	if err != nil {
		return false
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	var res string
	if err := db.QueryRow("PRAGMA integrity_check").Scan(&res); err != nil {
		return false
	}
	return strings.EqualFold(res, "ok")
}

// ManualBackup copies the database into the Backups folder and verifies
// the copy, mirroring the previous build's db_backup.
func (s *Store) ManualBackup(p *Paths) (string, error) {
	s.Checkpoint()
	name := "workspace_" + time.Now().UTC().Format("2006-01-02T15-04-05.000") + "_manual.db"
	file := filepath.Join(p.Backups, name)
	if err := copyFile(p.DB, file); err != nil {
		return "", err
	}
	if !VerifyDBFile(file) {
		os.Remove(file)
		return "", errString("备份完整性验证失败")
	}
	return file, nil
}

// DailyAutoBackup keeps one verified copy per calendar day (UTC+8),
// retaining the newest 30. Best-effort: failures are silent by design.
func (s *Store) DailyAutoBackup(p *Paths) {
	zone := time.FixedZone("UTC+8", 8*3600)
	today := time.Now().In(zone).Format("2006-01-02")
	file := filepath.Join(p.Backups, "workspace_"+today+"_auto.db")
	if fileExists(file) {
		return
	}
	s.Checkpoint()
	if err := copyFile(p.DB, file); err != nil {
		return
	}
	if !VerifyDBFile(file) {
		os.Remove(file)
		return
	}
	entries, err := os.ReadDir(p.Backups)
	if err != nil {
		return
	}
	autos := []string{}
	for _, e := range entries {
		name := e.Name()
		if strings.HasPrefix(name, "workspace_") && strings.HasSuffix(name, "_auto.db") {
			autos = append(autos, name)
		}
	}
	sort.Strings(autos)
	for len(autos) > 30 {
		os.Remove(filepath.Join(p.Backups, autos[0]))
		autos = autos[1:]
	}
}

type errString string

func (e errString) Error() string { return string(e) }
