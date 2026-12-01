// fakeax.c — a stand-in for the macOS Accessibility and CoreFoundation C
// functions that lib/speakerDrivers/axCore.js calls, with the SAME signatures,
// so the reader's FFI runs for real off a Mac (speaker-ax-core.test.js builds
// this with the system C compiler and points axCore at it).
//
// What it checks, by dying loudly (abort) the way a Mac would by crashing:
//   · every pointer handed in is one of ours (a narrowed or garbage pointer is
//     "not a CF object")
//   · nothing is used after its last release, nothing is released twice
//   · CFArrayCreate receives a real C array of our objects (koffi's marshaling)
// And what it counts, for the test to assert: live objects (a walk must leave
// none behind), requests to the "app" (one per element when batched), and the
// messaging timeout each element was given.
//
// The tree is a text file, one element per line, tab-separated:
//   id  parent  role  title  description  value  url  classes(space-separated)
// Element 0 is the application. A window is a child of the application with
// role AXWindow. A value starting "#num:" is a number, not a string (AXValue is
// not always a string). Freed objects are kept (poisoned), never returned to
// the allocator, so a late use is caught rather than undefined.

#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum { T_STRING = 7, T_ARRAY = 19, T_URL = 29, T_ELEMENT = 100, T_AXVALUE = 101, T_NUMBER = 102 };
#define MAGIC 0x51AC0FFEu

typedef struct Obj {
  uint32_t magic;
  int type;
  int rc;
  int dead;
  // T_STRING
  char *str;
  // T_ARRAY
  struct Obj **items;
  long count;
  int retains;
  // T_URL
  struct Obj *urlString;
  // T_ELEMENT
  int node;
  int pid;
  float timeout;
} Obj;

typedef struct Node {
  int id, parent;
  char *role, *title, *desc, *value, *url, *classes;
} Node;

static Node *g_nodes = NULL;
static int g_count = 0;
static int g_pid = 0;
static long g_live = 0;
static long g_calls = 0;        // requests to the "app" (copy one / copy many)
static long g_multi = 0;        // of which batched
static int g_no_multi = 0;      // refuse the batch (an app that does not support it)
static int g_trusted = 1;
static long g_timeouts = 0;     // elements given a messaging timeout
static float g_last_timeout = 0;

static void die(const char *what) { fprintf(stderr, "FAKEAX: %s\n", what); fflush(stderr); abort(); }

static Obj *check(const void *p) {
  if (!p) die("NULL where an object was required");
  const Obj *o = (const Obj *)p;
  if (o->magic != MAGIC) die("not a CF object (garbage or narrowed pointer)");
  if (o->dead) die("use after release");
  return (Obj *)p;
}

static Obj *mk(int type) {
  Obj *o = calloc(1, sizeof(Obj));
  o->magic = MAGIC; o->type = type; o->rc = 1;
  g_live++;
  return o;
}

static Obj *mkstr(const char *s) { Obj *o = mk(T_STRING); o->str = strdup(s ? s : ""); return o; }

static Obj *mkarr(long n, int retains) {
  Obj *o = mk(T_ARRAY);
  o->items = calloc(n > 0 ? n : 1, sizeof(Obj *));
  o->count = n; o->retains = retains;
  return o;
}

static Obj *mkel(int node, int pid) { Obj *o = mk(T_ELEMENT); o->node = node; o->pid = pid; return o; }

void CFRelease(const void *p) {
  Obj *o = check(p);
  if (--o->rc > 0) return;
  if (o->rc < 0) die("over-release");
  o->dead = 1;
  g_live--;
  if (o->type == T_ARRAY && o->retains) for (long i = 0; i < o->count; i++) if (o->items[i]) CFRelease(o->items[i]);
  if (o->type == T_URL && o->urlString) CFRelease(o->urlString);
}

// ── Test controls ──────────────────────────────────────────────────────────
static char *field(char **cur) {
  char *s = *cur;
  if (!s) return strdup("");
  char *tab = strchr(s, '\t');
  if (tab) { *tab = 0; *cur = tab + 1; } else { *cur = NULL; }
  size_t n = strlen(s);
  while (n && (s[n - 1] == '\n' || s[n - 1] == '\r')) s[--n] = 0;
  return strdup(s);
}

int fakeax_load(const char *path, int pid) {
  FILE *f = fopen(path, "r");
  if (!f) return -1;
  g_count = 0;
  free(g_nodes);
  g_nodes = calloc(20000, sizeof(Node));
  char line[8192];
  while (fgets(line, sizeof line, f) && g_count < 20000) {
    if (line[0] == '#' || line[0] == '\n') continue;
    char *cur = line;
    Node *n = &g_nodes[g_count];
    char *id = field(&cur), *parent = field(&cur);
    n->id = atoi(id); n->parent = atoi(parent);
    free(id); free(parent);
    n->role = field(&cur); n->title = field(&cur); n->desc = field(&cur);
    n->value = field(&cur); n->url = field(&cur); n->classes = field(&cur);
    if (n->id != g_count) { fclose(f); return -2; }   // ids are line order
    g_count++;
  }
  fclose(f);
  g_pid = pid;
  return g_count;
}

long fakeax_live(void) { return g_live; }
long fakeax_calls(void) { return g_calls; }
long fakeax_multi_calls(void) { return g_multi; }
long fakeax_timeouts(void) { return g_timeouts; }
double fakeax_last_timeout(void) { return g_last_timeout; }
void fakeax_reset_stats(void) { g_calls = 0; g_multi = 0; g_timeouts = 0; g_last_timeout = 0; }
void fakeax_set_no_multi(int on) { g_no_multi = on; }
void fakeax_set_trusted(int on) { g_trusted = on; }

// ── CoreFoundation ─────────────────────────────────────────────────────────
unsigned long CFStringGetTypeID(void) { return T_STRING; }
unsigned long CFArrayGetTypeID(void) { return T_ARRAY; }
unsigned long CFURLGetTypeID(void) { return T_URL; }
unsigned long CFGetTypeID(const void *p) { return (unsigned long)check(p)->type; }

void *CFStringCreateWithCString(void *alloc, const char *s, uint32_t enc) {
  (void)alloc;
  if (enc != 0x08000100u) die("CFStringCreateWithCString: not UTF-8");
  return mkstr(s);
}

// UTF-16 code units of a UTF-8 string, as CFStringGetLength answers.
long CFStringGetLength(const void *p) {
  Obj *o = check(p);
  if (o->type != T_STRING) die("CFStringGetLength on a non-string (unrecognized selector)");
  long n = 0;
  for (const unsigned char *s = (const unsigned char *)o->str; *s; s++) {
    if ((*s & 0xC0) == 0x80) continue;      // continuation byte
    n += (*s >= 0xF0) ? 2 : 1;               // outside the BMP: a surrogate pair
  }
  return n;
}

bool CFStringGetCString(const void *p, char *buf, long size, uint32_t enc) {
  Obj *o = check(p);
  if (o->type != T_STRING) die("CFStringGetCString on a non-string");
  if (enc != 0x08000100u) die("CFStringGetCString: not UTF-8");
  size_t need = strlen(o->str) + 1;
  if ((long)need > size) return false;
  memcpy(buf, o->str, need);
  return true;
}

long CFArrayGetCount(const void *p) {
  Obj *o = check(p);
  if (o->type != T_ARRAY) die("CFArrayGetCount on a non-array");
  return o->count;
}

const void *CFArrayGetValueAtIndex(const void *p, long i) {
  Obj *o = check(p);
  if (o->type != T_ARRAY) die("CFArrayGetValueAtIndex on a non-array");
  if (i < 0 || i >= o->count) die("CFArrayGetValueAtIndex out of range");
  return o->items[i];   // borrowed
}

void *CFArrayCreate(void *alloc, const void **values, long n, const void *callbacks) {
  (void)alloc;
  if (callbacks) die("CFArrayCreate: expected NULL callbacks");
  if (n < 0 || n > 64) die("CFArrayCreate: bad count");
  Obj *a = mkarr(n, 0);
  for (long i = 0; i < n; i++) a->items[i] = check(values[i]);   // a real C array of our objects
  return a;
}

const void *CFURLGetString(const void *p) {
  Obj *o = check(p);
  if (o->type != T_URL) die("CFURLGetString on a non-URL");
  return o->urlString;   // borrowed
}

// ── Accessibility ──────────────────────────────────────────────────────────
#define kAXErrorSuccess 0
#define kAXErrorInvalidUIElement -25202
#define kAXErrorCannotComplete -25204
#define kAXErrorAttributeUnsupported -25205
#define kAXErrorNoValue -25212

bool AXIsProcessTrusted(void) { return g_trusted != 0; }

void *AXUIElementCreateApplication(int pid) { return mkel(0, pid); }

int AXUIElementSetMessagingTimeout(void *p, float t) {
  Obj *o = check(p);
  if (o->type != T_ELEMENT) die("SetMessagingTimeout on a non-element");
  o->timeout = t; g_timeouts++; g_last_timeout = t;
  return kAXErrorSuccess;
}

static Obj *classList(const char *classes) {
  long n = 0;
  char *copy = strdup(classes);
  for (char *t = strtok(copy, " "); t; t = strtok(NULL, " ")) n++;
  free(copy);
  Obj *a = mkarr(n, 1);
  copy = strdup(classes);
  long i = 0;
  for (char *t = strtok(copy, " "); t; t = strtok(NULL, " ")) a->items[i++] = mkstr(t);
  free(copy);
  return a;
}

static Obj *childrenOf(int node, int pid, const char *onlyRole) {
  long n = 0;
  for (int i = 0; i < g_count; i++) if (g_nodes[i].parent == node && i != node && (!onlyRole || !strcmp(g_nodes[i].role, onlyRole))) n++;
  Obj *a = mkarr(n, 1);
  long k = 0;
  for (int i = 0; i < g_count; i++) if (g_nodes[i].parent == node && i != node && (!onlyRole || !strcmp(g_nodes[i].role, onlyRole))) a->items[k++] = mkel(i, pid);
  return a;
}

// The value of one attribute, as a new object (+1), or NULL with *err set.
static Obj *valueOf(Obj *el, const char *attr, int *err) {
  *err = kAXErrorSuccess;
  if (el->pid != g_pid || el->node < 0 || el->node >= g_count) { *err = kAXErrorCannotComplete; return NULL; }
  Node *n = &g_nodes[el->node];
  const char *s = NULL;
  if (!strcmp(attr, "AXRole")) s = n->role;
  else if (!strcmp(attr, "AXRoleDescription")) s = n->role;
  else if (!strcmp(attr, "AXTitle")) s = n->title;
  else if (!strcmp(attr, "AXDescription")) s = n->desc;
  else if (!strcmp(attr, "AXValue")) {
    if (!strncmp(n->value, "#num:", 5)) { Obj *num = mk(T_NUMBER); return num; }
    s = n->value;
  }
  else if (!strcmp(attr, "AXDOMClassList")) {
    if (!n->classes[0]) { *err = kAXErrorNoValue; return NULL; }
    return classList(n->classes);
  }
  else if (!strcmp(attr, "AXChildren")) return childrenOf(el->node, el->pid, NULL);
  else if (!strcmp(attr, "AXWindows")) {
    if (el->node != 0) { *err = kAXErrorAttributeUnsupported; return NULL; }
    return childrenOf(0, el->pid, "AXWindow");
  }
  else if (!strcmp(attr, "AXMainWindow") || !strcmp(attr, "AXFocusedWindow")) {
    if (el->node != 0) { *err = kAXErrorAttributeUnsupported; return NULL; }
    for (int i = 1; i < g_count; i++) if (g_nodes[i].parent == 0 && !strcmp(g_nodes[i].role, "AXWindow")) return mkel(i, el->pid);
    *err = kAXErrorNoValue; return NULL;
  }
  else if (!strcmp(attr, "AXURL")) {
    if (!n->url[0]) { *err = kAXErrorNoValue; return NULL; }
    Obj *u = mk(T_URL); u->urlString = mkstr(n->url); return u;
  }
  else { *err = kAXErrorAttributeUnsupported; return NULL; }
  if (!s || !s[0]) { *err = kAXErrorNoValue; return NULL; }
  return mkstr(s);
}

int AXUIElementCopyAttributeValue(void *p, const void *attrStr, void **out) {
  Obj *el = check(p);
  if (el->type != T_ELEMENT) die("CopyAttributeValue on a non-element");
  Obj *a = check(attrStr);
  if (a->type != T_STRING) die("attribute name is not a string");
  if (!out) die("CopyAttributeValue: NULL out");
  g_calls++;
  int err;
  Obj *v = valueOf(el, a->str, &err);
  *out = v;
  return v ? kAXErrorSuccess : err;
}

int AXUIElementCopyMultipleAttributeValues(void *p, const void *attrs, uint32_t opts, void **out) {
  Obj *el = check(p);
  if (el->type != T_ELEMENT) die("CopyMultipleAttributeValues on a non-element");
  Obj *names = check(attrs);
  if (names->type != T_ARRAY) die("attribute list is not an array");
  if (opts != 0) die("expected options 0");
  if (!out) die("CopyMultipleAttributeValues: NULL out");
  g_calls++;
  if (g_no_multi) { *out = NULL; return kAXErrorAttributeUnsupported; }
  g_multi++;
  if (el->pid != g_pid) { *out = NULL; return kAXErrorCannotComplete; }
  Obj *vals = mkarr(names->count, 1);
  for (long i = 0; i < names->count; i++) {
    Obj *name = check(names->items[i]);
    if (name->type != T_STRING) die("attribute name is not a string");
    int err;
    Obj *v = valueOf(el, name->str, &err);
    vals->items[i] = v ? v : mk(T_AXVALUE);   // a failed attribute: an AXValue error in its place
  }
  *out = vals;
  return kAXErrorSuccess;
}
