package main

import (
	"context"
	"embed"
	"errors"
	"io/fs"
	"net/http"
	"os/exec"
	goruntime "runtime"
	"strings"
	"sync"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	wailsruntime "github.com/wailsapp/wails/v2/pkg/runtime"

	"therapistworkstation/internal/bridge"
	"therapistworkstation/internal/core"
)

// AppVersion is the product version; scripts/check-version.cjs keeps it in
// sync with wails.json and the README.
const AppVersion = "3.33.0"

//go:embed all:web
var webAssets embed.FS

// shimJS gives the (unchanged) frontend the invoke bridge it expects,
// backed by the Go Dispatch method. It is injected into index.html by the
// asset server middleware below, before any page script runs.
const shimJS = `(function(){
  var ready = new Promise(function(resolve){
    (function chk(){
      if (window.go && window.go.bridge && window.go.bridge.Bridge && typeof window.go.bridge.Bridge.Dispatch === "function") resolve();
      else setTimeout(chk, 20);
    })();
  });
  window.__TAURI__ = { core: { invoke: function(cmd, args){
    return ready.then(function(){
      return window.go.bridge.Bridge.Dispatch(cmd, JSON.stringify(args || {}));
    }).then(function(txt){
      if (txt === undefined || txt === null || txt === "") return null;
      return JSON.parse(txt);
    });
  } } };
})();`

func shimMiddleware(assets fs.FS) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/" || r.URL.Path == "/index.html" {
				if data, err := fs.ReadFile(assets, "index.html"); err == nil {
					html := strings.Replace(string(data), "<head>", "<head>\n<script>"+shimJS+"</script>", 1)
					w.Header().Set("Content-Type", "text/html; charset=utf-8")
					_, _ = w.Write([]byte(html))
					return
				}
			}
			next.ServeHTTP(w, r)
		})
	}
}

type platform struct {
	mu  sync.Mutex
	ctx context.Context
}

func (p *platform) setCtx(ctx context.Context) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.ctx = ctx
}

func (p *platform) OpenPath(dir string) error {
	var cmd *exec.Cmd
	switch goruntime.GOOS {
	case "windows":
		cmd = exec.Command("explorer", dir)
	case "darwin":
		cmd = exec.Command("open", dir)
	default:
		cmd = exec.Command("xdg-open", dir)
	}
	return cmd.Start()
}

func (p *platform) PickFile(title string, pattern string) (string, error) {
	p.mu.Lock()
	ctx := p.ctx
	p.mu.Unlock()
	if ctx == nil {
		return "", errors.New("应用尚未就绪")
	}
	opts := wailsruntime.OpenDialogOptions{Title: title}
	if pattern != "" {
		opts.Filters = []wailsruntime.FileFilter{{DisplayName: title, Pattern: pattern}}
	}
	return wailsruntime.OpenFileDialog(ctx, opts)
}

func (p *platform) OpenURL(url string) error {
	p.mu.Lock()
	ctx := p.ctx
	p.mu.Unlock()
	if ctx != nil {
		wailsruntime.BrowserOpenURL(ctx, url)
		return nil
	}
	var cmd *exec.Cmd
	switch goruntime.GOOS {
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	case "darwin":
		cmd = exec.Command("open", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	return cmd.Start()
}

func main() {
	assets, err := fs.Sub(webAssets, "web")
	if err != nil {
		panic(err)
	}
	rt := core.NewRuntime()
	pf := &platform{}
	br := bridge.New(rt, pf)

	err = wails.Run(&options.App{
		Title:     "Practice Notes",
		Width:     1180,
		Height:    780,
		MinWidth:  900,
		MinHeight: 620,
		AssetServer: &assetserver.Options{
			Assets:     assets,
			Middleware: shimMiddleware(assets),
		},
		OnStartup: func(ctx context.Context) {
			pf.setCtx(ctx)
		},
		Bind: []interface{}{br},
	})
	if err != nil {
		panic(err)
	}
}
