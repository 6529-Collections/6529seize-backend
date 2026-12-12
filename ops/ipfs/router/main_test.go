package main

import (
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
)

const testCID = "bafkreiaudpxg3esyqxflkiwj54xvp56u5wvlltydqqssx5lucr6chkwcna"
const otherCID = "bafkreidjqpcndayq3aclg7sljbntkgqnlmhdrkc2vvhcdpkt4pm3etck5u"

type kuboCall struct {
	path  string
	query url.Values
}

// fakeKubo answers each RPC path with a status and body, and records calls.
type fakeKubo struct {
	mu      sync.Mutex
	calls   []kuboCall
	answers map[string]struct {
		status int
		body   string
	}
}

func (k *fakeKubo) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	k.mu.Lock()
	k.calls = append(k.calls, kuboCall{req.URL.Path, req.URL.Query()})
	answer, ok := k.answers[req.URL.Path]
	k.mu.Unlock()
	if !ok {
		w.WriteHeader(http.StatusOK)
		return
	}
	w.WriteHeader(answer.status)
	w.Write([]byte(answer.body))
}

func (k *fakeKubo) answer(path string, status int, body string) {
	if k.answers == nil {
		k.answers = map[string]struct {
			status int
			body   string
		}{}
	}
	k.answers[path] = struct {
		status int
		body   string
	}{status, body}
}

func testRouter(t *testing.T, kubo *fakeKubo, s state) *router {
	t.Helper()
	server := httptest.NewServer(kubo)
	t.Cleanup(server.Close)
	u, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	return &router{state: s, changed: make(chan struct{}), upstream: u, kubo: server.Client()}
}

func linkRequest(t *testing.T, r *router, method, target string) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	r.link(w, httptest.NewRequest(method, target, nil))
	return w
}

func linkURL(cid, path string) string {
	return "/link?" + url.Values{"cid": {cid}, "path": {path}}.Encode()
}

func TestLinkTarget(t *testing.T) {
	good := []struct{ path, parent string }{
		{"/6529-identity/profile-docs/au/" + testCID, "/6529-identity/profile-docs/au"},
		{"/6529-identity/" + testCID, "/6529-identity"},
	}
	for _, c := range good {
		cid, path, parent, ok := linkTarget(url.Values{"cid": {testCID}, "path": {c.path}})
		if !ok || cid != testCID || path != c.path || parent != c.parent {
			t.Errorf("refused %s: %v %s", c.path, ok, parent)
		}
	}
	bad := []url.Values{
		{"cid": {testCID}},
		{"cid": {testCID}, "path": {"/6529-identity/a/" + testCID}, "flush": {"false"}},
		{"cid": {testCID, testCID}, "path": {"/6529-identity/" + testCID}},
		{"cid": {testCID}, "path": {"/6529-identity/a/" + otherCID}},
		{"cid": {testCID}, "path": {"/private/" + testCID}},
		{"cid": {testCID}, "path": {"/6529-identity-x/" + testCID}},
		{"cid": {testCID}, "path": {"/6529-identity/../" + testCID}},
		{"cid": {testCID}, "path": {"/6529-identity/A/" + testCID}},
		{"cid": {testCID}, "path": {"/6529-identity/a/b/c/d/" + testCID}},
		{"cid": {testCID}, "path": {"/6529-identity//" + testCID}},
		{"cid": {"QmbFMke1KXqnYyBBWxB74N4c5SBnJMVAiMNRcGu6x1AwQH"}, "path": {"/6529-identity/QmbFMke1KXqnYyBBWxB74N4c5SBnJMVAiMNRcGu6x1AwQH"}},
	}
	for _, query := range bad {
		if _, _, _, ok := linkTarget(query); ok {
			t.Errorf("took %v", query)
		}
	}
}

func TestLinkMakesTheThreeCallsInOrder(t *testing.T) {
	kubo := &fakeKubo{}
	r := testRouter(t, kubo, state{Mode: "serve", MFSReady: true})
	path := "/6529-identity/profile-docs/au/" + testCID
	w := linkRequest(t, r, http.MethodPost, linkURL(testCID, path))
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"provided":true`) {
		t.Fatalf("answer %d %s", w.Code, w.Body.String())
	}
	want := []kuboCall{
		{"/api/v0/files/mkdir", url.Values{"arg": {"/6529-identity/profile-docs/au"}, "parents": {"true"}, "cid-version": {"1"}, "flush": {"false"}}},
		{"/api/v0/files/cp", url.Values{"arg": {"/ipfs/" + testCID, path}, "offline": {"true"}}},
		{"/api/v0/provide/once", url.Values{"arg": {testCID}}},
	}
	if len(kubo.calls) != len(want) {
		t.Fatalf("calls %v", kubo.calls)
	}
	for i, call := range want {
		got := kubo.calls[i]
		if got.path != call.path || got.query.Encode() != call.query.Encode() {
			t.Errorf("call %d: %s?%s, want %s?%s", i, got.path, got.query.Encode(), call.path, call.query.Encode())
		}
	}
	if r.localActive != 0 {
		t.Errorf("localActive %d", r.localActive)
	}
}

func TestLinkTakesTheSameCIDAgainAndRefusesAnother(t *testing.T) {
	path := "/6529-identity/profile-docs/au/" + testCID
	for _, c := range []struct {
		held   string
		status int
	}{{testCID, http.StatusOK}, {otherCID, http.StatusConflict}} {
		kubo := &fakeKubo{}
		kubo.answer("/api/v0/files/cp", http.StatusInternalServerError, `{"Message":"directory already has entry by that name"}`)
		kubo.answer("/api/v0/files/stat", http.StatusOK, `{"Hash":"`+c.held+`"}`)
		r := testRouter(t, kubo, state{Mode: "serve", MFSReady: true})
		w := linkRequest(t, r, http.MethodPost, linkURL(testCID, path))
		if w.Code != c.status {
			t.Errorf("held %s: answer %d %s", c.held, w.Code, w.Body.String())
		}
	}
}

func TestLinkStopsWhenACallFails(t *testing.T) {
	kubo := &fakeKubo{}
	kubo.answer("/api/v0/files/mkdir", http.StatusInternalServerError, `{"Message":"no"}`)
	r := testRouter(t, kubo, state{Mode: "serve", MFSReady: true})
	w := linkRequest(t, r, http.MethodPost, linkURL(testCID, "/6529-identity/a/"+testCID))
	if w.Code != http.StatusBadGateway || len(kubo.calls) != 1 {
		t.Fatalf("answer %d, calls %v", w.Code, kubo.calls)
	}

	kubo = &fakeKubo{}
	kubo.answer("/api/v0/files/cp", http.StatusInternalServerError, `{"Message":"block was not found locally (offline)"}`)
	kubo.answer("/api/v0/files/stat", http.StatusInternalServerError, `{"Message":"file does not exist"}`)
	r = testRouter(t, kubo, state{Mode: "serve", MFSReady: true})
	w = linkRequest(t, r, http.MethodPost, linkURL(testCID, "/6529-identity/a/"+testCID))
	if w.Code != http.StatusBadGateway {
		t.Fatalf("answer %d", w.Code)
	}
	for _, call := range kubo.calls {
		if call.path == provideOncePath {
			t.Fatal("provided a CID it did not link")
		}
	}
}

func TestLinkStillAnswersWhenProvideFails(t *testing.T) {
	kubo := &fakeKubo{}
	kubo.answer(provideOncePath, http.StatusInternalServerError, `{"Message":"no"}`)
	r := testRouter(t, kubo, state{Mode: "serve", MFSReady: true})
	w := linkRequest(t, r, http.MethodPost, linkURL(testCID, "/6529-identity/a/"+testCID))
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"provided":false`) {
		t.Fatalf("answer %d %s", w.Code, w.Body.String())
	}
}

func TestLinkRefusesWithoutCallingKubo(t *testing.T) {
	cases := []struct {
		method, target string
		status         int
	}{
		{http.MethodGet, linkURL(testCID, "/6529-identity/a/"+testCID), http.StatusForbidden},
		{http.MethodPost, "/api/v0/files/cp?arg=/ipfs/" + testCID, http.StatusForbidden},
		{http.MethodPost, linkURL(testCID, "/elsewhere/"+testCID), http.StatusBadRequest},
	}
	for _, c := range cases {
		kubo := &fakeKubo{}
		r := testRouter(t, kubo, state{Mode: "serve", MFSReady: true})
		w := linkRequest(t, r, c.method, c.target)
		if w.Code != c.status || len(kubo.calls) != 0 {
			t.Errorf("%s %s: answer %d, calls %v", c.method, c.target, w.Code, kubo.calls)
		}
	}
	kubo := &fakeKubo{}
	r := testRouter(t, kubo, state{Mode: "forward"})
	w := linkRequest(t, r, http.MethodPost, linkURL(testCID, "/6529-identity/a/"+testCID))
	if w.Code != http.StatusServiceUnavailable || len(kubo.calls) != 0 {
		t.Errorf("forwarding writer: answer %d, calls %v", w.Code, kubo.calls)
	}
}

func TestLinkWaitsForTheMFSRoot(t *testing.T) {
	kubo := &fakeKubo{}
	r := testRouter(t, kubo, state{Mode: "serve", MFSReady: false})
	done := make(chan int)
	go func() {
		done <- linkRequest(t, r, http.MethodPost, linkURL(testCID, "/6529-identity/a/"+testCID)).Code
	}()
	for {
		r.mu.Lock()
		waiting := r.waitingMFS
		r.mu.Unlock()
		if waiting == 1 {
			break
		}
	}
	if len(kubo.calls) != 0 {
		t.Fatal("called Kubo before the MFS root was ready")
	}
	r.mu.Lock()
	r.state.MFSReady = true
	close(r.changed)
	r.changed = make(chan struct{})
	r.mu.Unlock()
	if code := <-done; code != http.StatusOK {
		t.Fatalf("answer %d", code)
	}
}

func TestListenersOnLoopbackAndApart(t *testing.T) {
	cases := []struct {
		listen, link string
		ok           bool
	}{
		{"127.0.0.1:9080", "", true},
		{"127.0.0.1:9080", "127.0.0.1:9081", true},
		{"127.0.0.1:9080", "127.0.0.1:9080", false},
		{"127.0.0.1:9080", "127.0.0.1:09080", false},
		{"127.0.0.1:09080", "127.0.0.1:9080", false},
		{"127.0.0.1:9080", "0.0.0.0:9081", false},
		{"127.0.0.1:9080", "localhost:9081", false},
		{"127.0.0.1:9080", "127.0.0.1:", false},
		{"127.0.0.1:9080", "127.0.0.1:0", false},
		{"127.0.0.1:9080", "127.0.0.1:70000", false},
		{"0.0.0.0:9080", "", false},
		{"127.0.0.1", "", false},
	}
	for _, c := range cases {
		if got := listenersValid(c.listen, c.link); got != c.ok {
			t.Errorf("listenersValid(%q, %q) = %v", c.listen, c.link, got)
		}
	}
}

// logged records what a listener logs.
type logged struct {
	mu    sync.Mutex
	lines []string
}

func (l *logged) logf(format string, args ...any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.lines = append(l.lines, fmt.Sprintf(format, args...))
}

// A taken link address is logged and returns; main then starts the upload
// listener as before. A log.Fatal here would end this test process.
func TestLinkListenerBindFailureIsNotFatal(t *testing.T) {
	taken, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer taken.Close()
	var logs logged
	if s := serveLinks(taken.Addr().String(), http.NotFoundHandler(), logs.logf); s != nil {
		s.Close()
		t.Fatal("served links on a taken address")
	}
	if len(logs.lines) != 1 || !strings.HasPrefix(logs.lines[0], "Link listener off: ") {
		t.Fatalf("logged %q", logs.lines)
	}
}

func TestLinkListenerServesLinks(t *testing.T) {
	kubo := &fakeKubo{}
	r := testRouter(t, kubo, state{Mode: "serve", MFSReady: true})
	free, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := free.Addr().String()
	free.Close()
	var logs logged
	s := serveLinks(addr, http.HandlerFunc(r.link), logs.logf)
	if s == nil {
		t.Fatalf("no listener: %q", logs.lines)
	}
	defer s.Close()
	response, err := http.Post("http://"+addr+linkURL(testCID, "/6529-identity/a/"+testCID), "", nil)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("answer %d", response.StatusCode)
	}
}
