package core

import (
	"encoding/json"
	"os"
)

// access.json: per-user password verifiers and wrapped database keys.
// The format is identical to the previous desktop build (version 2), so
// existing accounts and passwords carry over without any change.

type AccessUser struct {
	ID          string     `json:"id"`
	Username    string     `json:"username"`
	DisplayName string     `json:"displayName"`
	Role        string     `json:"role"`
	Active      bool       `json:"active"`
	Salt        string     `json:"salt"`
	Verifier    string     `json:"verifier"`
	WrappedKey  WrappedKey `json:"wrappedKey"`
}

type AccessFile struct {
	Version int          `json:"version"`
	Users   []AccessUser `json:"users"`
}

func ReadAccess(path string) AccessFile {
	empty := AccessFile{Version: 2, Users: []AccessUser{}}
	data, err := os.ReadFile(path)
	if err != nil {
		return empty
	}
	var a AccessFile
	if err := json.Unmarshal(data, &a); err != nil {
		return empty
	}
	if a.Users == nil {
		a.Users = []AccessUser{}
	}
	return a
}

func WriteAccess(path string, a *AccessFile) error {
	data, err := json.MarshalIndent(a, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
