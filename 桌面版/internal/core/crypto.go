package core

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"strings"

	"golang.org/x/crypto/scrypt"
)

// Access control cryptography, byte-compatible with the previous desktop
// build: scrypt(N=32768, r=8, p=1, 32) key derivation, HMAC-SHA256 verifier
// over the access domain string, AES-256-GCM key wrapping. Existing
// access.json files keep working unchanged.

const accessDomain = "therapist-workstation-access-v2"

func derive(password string, salt []byte) ([]byte, error) {
	return scrypt.Key([]byte(password), salt, 32768, 8, 1, 32)
}

func Verifier(password string, salt []byte) (string, error) {
	k, err := derive(password, salt)
	if err != nil {
		return "", err
	}
	mac := hmac.New(sha256.New, k)
	mac.Write([]byte(accessDomain))
	return hex.EncodeToString(mac.Sum(nil)), nil
}

func PasswordHash(password string, salt []byte) (string, error) {
	k, err := derive(password, salt)
	if err != nil {
		return "", err
	}
	return hex.EncodeToString(k), nil
}

func CtEqHex(a, b string) bool {
	x, err1 := hex.DecodeString(a)
	y, err2 := hex.DecodeString(b)
	if err1 != nil || err2 != nil || len(x) != len(y) {
		return false
	}
	return subtle.ConstantTimeCompare(x, y) == 1
}

type WrappedKey struct {
	Nonce string `json:"nonce"`
	Data  string `json:"data"`
}

func WrapKey(dbKey []byte, password string, salt []byte) (WrappedKey, error) {
	kek, err := derive(password, salt)
	if err != nil {
		return WrappedKey{}, err
	}
	block, err := aes.NewCipher(kek)
	if err != nil {
		return WrappedKey{}, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return WrappedKey{}, err
	}
	nonce := make([]byte, 12)
	if _, err := rand.Read(nonce); err != nil {
		return WrappedKey{}, err
	}
	data := gcm.Seal(nil, nonce, dbKey, nil)
	return WrappedKey{Nonce: hex.EncodeToString(nonce), Data: hex.EncodeToString(data)}, nil
}

func UnwrapKey(w WrappedKey, password string, salt []byte) ([]byte, error) {
	kek, err := derive(password, salt)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(kek)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce, err := hex.DecodeString(w.Nonce)
	if err != nil {
		return nil, errors.New("凭据损坏")
	}
	data, err := hex.DecodeString(w.Data)
	if err != nil {
		return nil, errors.New("凭据损坏")
	}
	plain, err := gcm.Open(nil, nonce, data, nil)
	if err != nil {
		return nil, errors.New("用户名或密码不正确。")
	}
	if len(plain) != 32 {
		return nil, errors.New("数据库密钥长度无效")
	}
	return plain, nil
}

func RandomBytes(n int) []byte {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return b
}

// NewUUID returns a random RFC 4122 v4 UUID string.
func NewUUID() string {
	b := RandomBytes(16)
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	s := hex.EncodeToString(b)
	return s[0:8] + "-" + s[8:12] + "-" + s[12:16] + "-" + s[16:20] + "-" + s[20:32]
}

// AuditKey derives the audit-log HMAC key from the database key.
func AuditKey(dbKey []byte) []byte {
	h := sha256.New()
	h.Write([]byte("audit-v2|"))
	h.Write(dbKey)
	return h.Sum(nil)
}

// Record-body encryption for the local database file: every stored JSON
// payload is sealed with AES-256-GCM under the database key, so the file
// on disk contains no readable client content.
const blobPrefix = "gcm1:"

func EncryptBlob(key, plaintext []byte) (string, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, 12)
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	sealed := gcm.Seal(nil, nonce, plaintext, nil)
	buf := make([]byte, 0, len(nonce)+len(sealed))
	buf = append(buf, nonce...)
	buf = append(buf, sealed...)
	return blobPrefix + base64.StdEncoding.EncodeToString(buf), nil
}

func DecryptBlob(key []byte, stored string) ([]byte, error) {
	if !strings.HasPrefix(stored, blobPrefix) {
		return []byte(stored), nil
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(stored, blobPrefix))
	if err != nil {
		return nil, err
	}
	if len(raw) < 12 {
		return nil, errors.New("数据损坏")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return gcm.Open(nil, raw[:12], raw[12:], nil)
}
