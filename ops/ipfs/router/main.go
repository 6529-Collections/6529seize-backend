// The upload router fences one writer without rejecting or replaying uploads.
// Requests already assigned locally finish there; later requests are forwarded
// synchronously to the verified replacement. Only root can change the target.
package main

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

type state struct {
	Mode         string `json:"mode"`
	Epoch        uint64 `json:"epoch"`
	MFSReady     bool   `json:"mfsReady"`
	Target       string `json:"target,omitempty"`
	TargetNodeID string `json:"targetNodeId,omitempty"`
	Certificate  string `json:"certificate,omitempty"`
}

type router struct {
	mu           sync.Mutex
	state        state
	local        *httputil.ReverseProxy
	remote       *httputil.ReverseProxy
	localActive  int
	remoteActive int
	path         string
	nodeID       string
	source       string
	changed      chan struct{}
	waitingMFS   int
	upstream     *url.URL
	kubo         *http.Client
}

func proxy(target *url.URL, transport http.RoundTripper, forwarded bool) *httputil.ReverseProxy {
	p := httputil.NewSingleHostReverseProxy(target)
	p.Transport = transport
	p.ErrorLog = log.New(io.Discard, "", 0)
	p.FlushInterval = -1
	director := p.Director
	p.Director = func(r *http.Request) {
		director(r)
		if forwarded {
			r.Host = "api-ipfs.6529.io"
			r.Header.Set("X-6529-IPFS-Hop", "1")
		}
	}
	p.ErrorHandler = func(w http.ResponseWriter, _ *http.Request, _ error) {
		http.Error(w, "IPFS upstream unavailable", http.StatusBadGateway)
	}
	return p
}

func remoteProxy(s state, nodeID string) (*httputil.ReverseProxy, error) {
	if s.Mode == "serve" {
		if s.Target != "" || s.TargetNodeID != "" || s.Certificate != "" {
			return nil, errors.New("serve state cannot contain a target")
		}
		return nil, nil
	}
	if s.Mode != "forward" || s.TargetNodeID == "" || s.TargetNodeID == nodeID {
		return nil, errors.New("invalid forwarding identity")
	}
	u, err := url.Parse(s.Target)
	if err != nil || u.Scheme != "https" || u.Port() == "" || u.Path != "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("target must be an explicit private HTTPS address")
	}
	ip := net.ParseIP(u.Hostname())
	if ip == nil || !ip.IsPrivate() || ip.To4() == nil {
		return nil, errors.New("target must use a private IPv4 address")
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM([]byte(s.Certificate)) {
		return nil, errors.New("target certificate is required")
	}
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.Proxy = nil
	t.TLSClientConfig = &tls.Config{RootCAs: roots, ServerName: "api-ipfs.6529.io", MinVersion: tls.VersionTLS12}
	return proxy(u, t, true), nil
}

func persist(path string, s state) error {
	data, err := json.Marshal(s)
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".router-state-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	defer f.Close()
	if err = f.Chmod(0600); err != nil {
		return err
	}
	if _, err = f.Write(data); err != nil {
		return err
	}
	if err = f.Sync(); err != nil {
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	if err = os.Rename(f.Name(), path); err != nil {
		return err
	}
	d, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

func (r *router) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if req.URL.Path != "/api/v0/add" || (req.Method != http.MethodPost && req.Method != http.MethodOptions) {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}
	mfsWrite := false
	for _, value := range req.URL.Query()["to-files"] {
		mfsWrite = mfsWrite || value != ""
	}
	r.mu.Lock()
	// Immutable adds can continue during the final pin union. Mutable Files API
	// adds wait synchronously until the last source MFS root has been installed.
	// They have not reached Kubo and cannot change the destination baseline.
	for mfsWrite && r.state.Mode == "serve" && !r.state.MFSReady {
		change := r.changed
		r.waitingMFS++
		r.mu.Unlock()
		select {
		case <-req.Context().Done():
			r.mu.Lock()
			r.waitingMFS--
			r.mu.Unlock()
			return
		case <-change:
		}
		r.mu.Lock()
		r.waitingMFS--
	}
	forward := r.state.Mode == "forward"
	p := r.local
	if forward {
		if req.Header.Get("X-6529-IPFS-Hop") != "" {
			r.mu.Unlock()
			http.Error(w, "Forwarding cycle refused", http.StatusBadGateway)
			return
		}
		p = r.remote
		r.remoteActive++
	} else {
		r.localActive++
	}
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		if forward {
			r.remoteActive--
		} else {
			r.localActive--
		}
	}()
	p.ServeHTTP(w, req)
}

func (r *router) control(w http.ResponseWriter, req *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if req.URL.Path != "/state" {
		http.Error(w, "Not found", http.StatusNotFound)
		return
	}
	if req.Method == http.MethodPost {
		var input struct {
			ExpectedEpoch uint64 `json:"expectedEpoch"`
			State         state  `json:"state"`
		}
		decoder := json.NewDecoder(http.MaxBytesReader(w, req.Body, 16384))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&input) != nil {
			http.Error(w, "Invalid state", http.StatusBadRequest)
			return
		}
		p, err := remoteProxy(input.State, r.nodeID)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		r.mu.Lock()
		if input.ExpectedEpoch != r.state.Epoch || input.State.Epoch != r.state.Epoch+1 {
			r.mu.Unlock()
			http.Error(w, "State changed; reconcile before retrying", http.StatusConflict)
			return
		}
		if err = persist(r.path, input.State); err != nil {
			r.mu.Unlock()
			http.Error(w, "State was not persisted", http.StatusInternalServerError)
			return
		}
		r.state, r.remote = input.State, p
		close(r.changed)
		r.changed = make(chan struct{})
		r.mu.Unlock()
	} else if req.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	json.NewEncoder(w).Encode(map[string]any{
		"mode": r.state.Mode, "epoch": r.state.Epoch, "targetNodeId": r.state.TargetNodeID,
		"nodeId": r.nodeID, "sourceSha": r.source,
		"localActive": r.localActive, "forwardActive": r.remoteActive,
		"mfsReady": r.state.MFSReady, "waitingMfs": r.waitingMFS,
	})
}

// Public identity documents are announced only once linked into the
// node's MFS under /6529-identity/. The link listener, off unless
// -link-listen is set, takes one request shape from the backend:
//
//	POST /link?cid=<raw CID>&path=/6529-identity/<folders>/<the same CID>
//
// and makes three Kubo calls that change state: files/mkdir of the parent
// folder (cid-version=1, flush=false), files/cp from /ipfs/<cid> with
// offline=true (a CID the node does not hold fails and is never fetched;
// its flush writes the MFS root once per link), then provide/once for the
// CID. When files/cp fails, a read-only files/stat of the path tells a
// link made before from a path holding another CID. Nothing else of the
// Files API or of Kubo is reachable through it, and the public add route
// never writes to MFS through it. Linking a path that already holds the
// same CID succeeds; a path holding another CID is refused. Like MFS adds,
// links wait for the MFS root during a handover, and a forwarding writer
// refuses them (the backend retries).
const (
	linkRoot       = "/6529-identity"
	linkFolders    = 3
	kuboCallLimit  = 60 * time.Second
	kuboAnswerSize = 1 << 16
	// The Kubo RPC path of `ipfs provide once`.
	provideOncePath = "/api/v0/provide/once"
)

var (
	rawCIDText  = regexp.MustCompile(`^bafkrei[a-z2-7]{52}$`)
	linkSegment = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)
)

// linkTarget checks a link request's query: one raw CID and one path under
// linkRoot, at most linkFolders folders deep, named by that CID.
func linkTarget(query url.Values) (cid, path, parent string, ok bool) {
	if len(query) != 2 || len(query["cid"]) != 1 || len(query["path"]) != 1 {
		return "", "", "", false
	}
	cid, path = query.Get("cid"), query.Get("path")
	if !rawCIDText.MatchString(cid) || !strings.HasPrefix(path, linkRoot+"/") {
		return "", "", "", false
	}
	segments := strings.Split(strings.TrimPrefix(path, linkRoot+"/"), "/")
	if len(segments) < 1 || len(segments) > linkFolders+1 || segments[len(segments)-1] != cid {
		return "", "", "", false
	}
	for _, segment := range segments[:len(segments)-1] {
		if !linkSegment.MatchString(segment) {
			return "", "", "", false
		}
	}
	parent = linkRoot
	if len(segments) > 1 {
		parent = linkRoot + "/" + strings.Join(segments[:len(segments)-1], "/")
	}
	return cid, path, parent, true
}

// kuboCall POSTs one RPC call to the local Kubo and returns its answer.
func (r *router) kuboCall(req *http.Request, path string, query url.Values) (int, []byte, error) {
	u := *r.upstream
	u.Path = path
	u.RawQuery = query.Encode()
	call, err := http.NewRequestWithContext(req.Context(), http.MethodPost, u.String(), nil)
	if err != nil {
		return 0, nil, err
	}
	response, err := r.kubo.Do(call)
	if err != nil {
		return 0, nil, err
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, kuboAnswerSize))
	return response.StatusCode, body, err
}

// linkedHash is the CID MFS holds at path, or "" if it holds none.
func (r *router) linkedHash(req *http.Request, path string) string {
	status, body, err := r.kuboCall(req, "/api/v0/files/stat", url.Values{"arg": {path}, "hash": {"true"}})
	if err != nil || status != http.StatusOK {
		return ""
	}
	var stat struct {
		Hash string `json:"Hash"`
	}
	if json.Unmarshal(body, &stat) != nil {
		return ""
	}
	return stat.Hash
}

func linkAnswer(w http.ResponseWriter, status int, value map[string]any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(value)
}

func (r *router) link(w http.ResponseWriter, req *http.Request) {
	if req.URL.Path != "/link" || req.Method != http.MethodPost {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}
	cid, path, parent, ok := linkTarget(req.URL.Query())
	if !ok {
		linkAnswer(w, http.StatusBadRequest, map[string]any{"error": "bad_link"})
		return
	}
	r.mu.Lock()
	for r.state.Mode == "serve" && !r.state.MFSReady {
		change := r.changed
		r.waitingMFS++
		r.mu.Unlock()
		select {
		case <-req.Context().Done():
			r.mu.Lock()
			r.waitingMFS--
			r.mu.Unlock()
			return
		case <-change:
		}
		r.mu.Lock()
		r.waitingMFS--
	}
	if r.state.Mode != "serve" {
		r.mu.Unlock()
		linkAnswer(w, http.StatusServiceUnavailable, map[string]any{"error": "writer_moving"})
		return
	}
	r.localActive++
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		r.localActive--
		r.mu.Unlock()
	}()
	status, _, err := r.kuboCall(req, "/api/v0/files/mkdir", url.Values{
		"arg": {parent}, "parents": {"true"}, "cid-version": {"1"}, "flush": {"false"},
	})
	if err != nil || status != http.StatusOK {
		linkAnswer(w, http.StatusBadGateway, map[string]any{"error": "mkdir_failed"})
		return
	}
	status, _, err = r.kuboCall(req, "/api/v0/files/cp", url.Values{
		"arg": {"/ipfs/" + cid, path}, "offline": {"true"},
	})
	if err != nil {
		linkAnswer(w, http.StatusBadGateway, map[string]any{"error": "cp_failed"})
		return
	}
	if status != http.StatusOK {
		switch held := r.linkedHash(req, path); held {
		case cid:
			// Linked before: the same CID at the same path.
		case "":
			linkAnswer(w, http.StatusBadGateway, map[string]any{"error": "cp_failed"})
			return
		default:
			linkAnswer(w, http.StatusConflict, map[string]any{"error": "path_holds_another_cid"})
			return
		}
	}
	status, _, err = r.kuboCall(req, provideOncePath, url.Values{"arg": {cid}})
	provided := err == nil && status == http.StatusOK
	linkAnswer(w, http.StatusOK, map[string]any{"cid": cid, "path": path, "linked": true, "provided": provided})
}

// loopbackPort is the port of a 127.0.0.1:<port> address, or 0 if addr
// is not one.
func loopbackPort(addr string) int {
	host, port, err := net.SplitHostPort(addr)
	if err != nil || host != "127.0.0.1" {
		return 0
	}
	n, err := strconv.Atoi(port)
	if err != nil || n < 1 || n > 65535 {
		return 0
	}
	return n
}

// listenersValid checks the upload address and the optional link address:
// both on loopback, on different ports.
func listenersValid(listen, linkListen string) bool {
	upload := loopbackPort(listen)
	if upload == 0 {
		return false
	}
	if linkListen == "" {
		return true
	}
	link := loopbackPort(linkListen)
	return link != 0 && link != upload
}

// serveLinks starts the link listener. A failure to bind it, or a later
// failure, is logged and leaves the router serving uploads; links then
// fail on the backend's side, which tries them again.
func serveLinks(addr string, handler http.Handler, logf func(string, ...any)) *http.Server {
	socket, err := net.Listen("tcp", addr)
	if err != nil {
		logf("Link listener off: %v", err)
		return nil
	}
	s := &http.Server{Handler: handler, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		if err := s.Serve(socket); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logf("Link listener stopped: %v", err)
		}
	}()
	return s
}

func main() {
	listen := flag.String("listen", "127.0.0.1:9080", "loopback upload address")
	upstream := flag.String("upstream", "http://127.0.0.1:5001", "local Kubo RPC address")
	control := flag.String("control", "/run/6529-ipfs-router/control.sock", "root-only Unix control socket")
	path := flag.String("state", "/etc/6529-ipfs/router-state.json", "persistent routing state")
	node := flag.String("node-id", "", "EC2 instance identity")
	source := flag.String("source-sha", "", "reviewed release SHA")
	linkListen := flag.String("link-listen", "", "loopback address for MFS links from the backend; off when empty")
	flag.Parse()
	if !listenersValid(*listen, *linkListen) || *node == "" || len(*source) != 40 {
		log.Fatal("Explicit node/source identity and loopback listener required")
	}
	data, err := os.ReadFile(*path)
	if err != nil {
		log.Fatal("Persistent initial state required")
	}
	r := &router{path: *path, nodeID: *node, source: *source, changed: make(chan struct{})}
	if json.Unmarshal(data, &r.state) != nil {
		log.Fatal("Invalid persisted state")
	}
	r.remote, err = remoteProxy(r.state, *node)
	if err != nil {
		log.Fatal(err)
	}
	u, err := url.Parse(*upstream)
	if err != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.Port() == "" || u.Path != "" || u.User != nil || u.RawQuery != "" {
		log.Fatal("Kubo upstream must be an explicit loopback address")
	}
	r.local = proxy(u, http.DefaultTransport, false)
	r.upstream, r.kubo = u, &http.Client{Timeout: kuboCallLimit}
	if err = os.MkdirAll(filepath.Dir(*control), 0700); err != nil {
		log.Fatal(err)
	}
	if err = os.Remove(*control); err != nil && !errors.Is(err, os.ErrNotExist) {
		log.Fatal(err)
	}
	socket, err := net.Listen("unix", *control)
	if err != nil {
		log.Fatal(err)
	}
	if err = os.Chmod(*control, 0600); err != nil {
		log.Fatal(err)
	}
	go func() {
		s := &http.Server{Handler: http.HandlerFunc(r.control), ReadHeaderTimeout: 5 * time.Second}
		log.Fatal(s.Serve(socket))
	}()
	if *linkListen != "" {
		serveLinks(*linkListen, http.HandlerFunc(r.link), log.Printf)
	}
	s := &http.Server{Addr: *listen, Handler: r, ReadHeaderTimeout: 15 * time.Second, IdleTimeout: 65 * time.Second}
	fmt.Println("IPFS upload router ready")
	log.Fatal(s.ListenAndServe())
}
