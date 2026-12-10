#define _GNU_SOURCE
#include <dlfcn.h>
#include <string.h>

typedef void *(*thread_func)(void *);

extern void *g_thread_self(void);
extern void *g_thread_ref(void *thread);

static int runs_inline(const char *name)
{
    return name != NULL && (strcmp(name, "[pango] FcFontSetMatch") == 0 || strcmp(name, "[pango] FcFontSetSort") == 0);
}

void *g_thread_new(const char *name, thread_func func, void *data)
{
    static void *(*real)(const char *, thread_func, void *);

    if (runs_inline(name)) {
        func(data);
        return g_thread_ref(g_thread_self());
    }
    if (real == NULL)
        real = (void *(*)(const char *, thread_func, void *))dlsym(RTLD_NEXT, "g_thread_new");
    return real(name, func, data);
}
