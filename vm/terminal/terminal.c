// SPDX-License-Identifier: GPL-2.0-only
// Copyright (c) 2026 Samuel Galanakis
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/fb.h>
#include <linux/input.h>
#include <poll.h>
#include <pty.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <vterm.h>

#include "font.h"

enum { CELL_W = 8, CELL_H = 16, BACKGROUND = 0x17222e, FOREGROUND = 0xe6edf3 };

struct terminal {
    uint32_t *pixels;
    size_t mapped_bytes;
    unsigned stride, rows, cols;
    bool *dirty;
    bool keys[KEY_MAX + 1], caps;
    VTerm *vt;
    VTermScreen *screen;
    VTermPos cursor;
    bool cursor_visible;
    int master;
    char input_queue[4096];
    size_t queued;
    bool input_overflow;
};

/* kwfb exposes Glimmer's XRGB8888 framebuffer through /dev/fb0. The
 * mapping keeps it open for the lifetime of this display program. */
static int framebuffer(struct terminal *term)
{
    struct fb_var_screeninfo var;
    struct fb_fix_screeninfo fix;
    int fd = open("/dev/fb0", O_RDWR | O_CLOEXEC);
    if (fd < 0)
        return -1;
    if (ioctl(fd, FBIOGET_VSCREENINFO, &var) < 0 ||
        ioctl(fd, FBIOGET_FSCREENINFO, &fix) < 0) {
        int saved = errno;
        close(fd);
        errno = saved;
        return -1;
    }
    if (var.bits_per_pixel != 32 || var.red.offset != 16 ||
        var.green.offset != 8 || var.blue.offset != 0 ||
        var.xres < CELL_W || var.yres < CELL_H ||
        fix.line_length % 4 || fix.line_length / 4 < var.xres ||
        fix.smem_len / fix.line_length < var.yres) {
        close(fd);
        errno = ENOTSUP;
        return -1;
    }
    term->pixels = mmap(NULL, fix.smem_len, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    int saved = errno;
    close(fd);
    if (term->pixels == MAP_FAILED) {
        errno = saved;
        return -1;
    }
    term->stride = fix.line_length / 4;
    term->mapped_bytes = fix.smem_len;
    term->rows = var.yres / CELL_H;
    term->cols = var.xres / CELL_W;
    for (unsigned i = 0; i < fix.smem_len / 4; ++i)
        term->pixels[i] = BACKGROUND;
    return 0;
}

static int keyboard(void)
{
    enum { WORD_BITS = sizeof(unsigned long) * 8 };
    for (unsigned i = 0; i < 16; ++i) {
        char path[32];
        snprintf(path, sizeof(path), "/dev/input/event%u", i);
        int fd = open(path, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
        if (fd < 0)
            continue;
        unsigned long keys[KEY_MAX / WORD_BITS + 1] = {0};
        if (ioctl(fd, EVIOCGBIT(EV_KEY, sizeof(keys)), keys) >= 0 &&
            (keys[KEY_ENTER / WORD_BITS] & (1UL << (KEY_ENTER % WORD_BITS))) &&
            (keys[KEY_SPACE / WORD_BITS] & (1UL << (KEY_SPACE % WORD_BITS))))
            return fd;
        close(fd);
    }
    errno = ENODEV;
    return -1;
}

static const char printable[KEY_MAX + 1][2] = {
    [KEY_1] = "1!", [KEY_2] = "2@", [KEY_3] = "3#", [KEY_4] = "4$",
    [KEY_5] = "5%", [KEY_6] = "6^", [KEY_7] = "7&", [KEY_8] = "8*",
    [KEY_9] = "9(", [KEY_0] = "0)", [KEY_MINUS] = "-_", [KEY_EQUAL] = "=+",
    [KEY_Q] = "qQ", [KEY_W] = "wW", [KEY_E] = "eE", [KEY_R] = "rR",
    [KEY_T] = "tT", [KEY_Y] = "yY", [KEY_U] = "uU", [KEY_I] = "iI",
    [KEY_O] = "oO", [KEY_P] = "pP", [KEY_LEFTBRACE] = "[{", [KEY_RIGHTBRACE] = "]}",
    [KEY_A] = "aA", [KEY_S] = "sS", [KEY_D] = "dD", [KEY_F] = "fF",
    [KEY_G] = "gG", [KEY_H] = "hH", [KEY_J] = "jJ", [KEY_K] = "kK",
    [KEY_L] = "lL", [KEY_SEMICOLON] = ";:", [KEY_APOSTROPHE] = "'\"",
    [KEY_GRAVE] = "`~", [KEY_BACKSLASH] = "\\|",
    [KEY_Z] = "zZ", [KEY_X] = "xX", [KEY_C] = "cC", [KEY_V] = "vV",
    [KEY_B] = "bB", [KEY_N] = "nN", [KEY_M] = "mM", [KEY_COMMA] = ",<",
    [KEY_DOT] = ".>", [KEY_SLASH] = "/?", [KEY_SPACE] = "  ",
};

static const VTermKey special[KEY_MAX + 1] = {
    [KEY_ENTER] = VTERM_KEY_ENTER, [KEY_ESC] = VTERM_KEY_ESCAPE,
    [KEY_TAB] = VTERM_KEY_TAB, [KEY_BACKSPACE] = VTERM_KEY_BACKSPACE,
    [KEY_UP] = VTERM_KEY_UP, [KEY_DOWN] = VTERM_KEY_DOWN,
    [KEY_LEFT] = VTERM_KEY_LEFT, [KEY_RIGHT] = VTERM_KEY_RIGHT,
    [KEY_HOME] = VTERM_KEY_HOME, [KEY_END] = VTERM_KEY_END,
    [KEY_PAGEUP] = VTERM_KEY_PAGEUP, [KEY_PAGEDOWN] = VTERM_KEY_PAGEDOWN,
    [KEY_INSERT] = VTERM_KEY_INS, [KEY_DELETE] = VTERM_KEY_DEL,
    [KEY_F1] = VTERM_KEY_FUNCTION(1), [KEY_F2] = VTERM_KEY_FUNCTION(2),
    [KEY_F3] = VTERM_KEY_FUNCTION(3), [KEY_F4] = VTERM_KEY_FUNCTION(4),
    [KEY_F5] = VTERM_KEY_FUNCTION(5), [KEY_F6] = VTERM_KEY_FUNCTION(6),
    [KEY_F7] = VTERM_KEY_FUNCTION(7), [KEY_F8] = VTERM_KEY_FUNCTION(8),
    [KEY_F9] = VTERM_KEY_FUNCTION(9), [KEY_F10] = VTERM_KEY_FUNCTION(10),
    [KEY_F11] = VTERM_KEY_FUNCTION(11), [KEY_F12] = VTERM_KEY_FUNCTION(12),
    [KEY_KPENTER] = VTERM_KEY_KP_ENTER, [KEY_KP0] = VTERM_KEY_KP_0,
    [KEY_KP1] = VTERM_KEY_KP_1, [KEY_KP2] = VTERM_KEY_KP_2,
    [KEY_KP3] = VTERM_KEY_KP_3, [KEY_KP4] = VTERM_KEY_KP_4,
    [KEY_KP5] = VTERM_KEY_KP_5, [KEY_KP6] = VTERM_KEY_KP_6,
    [KEY_KP7] = VTERM_KEY_KP_7, [KEY_KP8] = VTERM_KEY_KP_8,
    [KEY_KP9] = VTERM_KEY_KP_9, [KEY_KPSLASH] = VTERM_KEY_KP_DIVIDE,
    [KEY_KPASTERISK] = VTERM_KEY_KP_MULT, [KEY_KPMINUS] = VTERM_KEY_KP_MINUS,
    [KEY_KPPLUS] = VTERM_KEY_KP_PLUS, [KEY_KPDOT] = VTERM_KEY_KP_PERIOD,
};

static void key(struct terminal *term, const struct input_event *event)
{
    const unsigned code = event->code;
    if (event->type != EV_KEY || code > KEY_MAX)
        return;
    term->keys[code] = event->value != 0;
    if (!event->value)
        return;
    if (code == KEY_CAPSLOCK && event->value == 1)
        term->caps = !term->caps;
    bool shift = term->keys[KEY_LEFTSHIFT] || term->keys[KEY_RIGHTSHIFT];
    unsigned mod = (term->keys[KEY_LEFTCTRL] || term->keys[KEY_RIGHTCTRL]) ? VTERM_MOD_CTRL : 0;
    if (term->keys[KEY_LEFTALT] || term->keys[KEY_RIGHTALT])
        mod |= VTERM_MOD_ALT;
    if (special[code]) {
        vterm_keyboard_key(term->vt, special[code], mod | (shift ? VTERM_MOD_SHIFT : 0));
    } else if (printable[code][0]) {
        bool upper = shift ^ (term->caps && printable[code][0] >= 'a' && printable[code][0] <= 'z');
        vterm_keyboard_unichar(term->vt, printable[code][upper], mod);
    }
}

static void pty_input(const char *data, size_t size, void *user)
{
    struct terminal *term = user;
    if (size > sizeof(term->input_queue) - term->queued) {
        term->input_overflow = true;
        return;
    }
    memcpy(term->input_queue + term->queued, data, size);
    term->queued += size;
}

static int damage(VTermRect rect, void *user)
{
    struct terminal *term = user;
    for (int row = rect.start_row; row < rect.end_row; ++row)
        term->dirty[row] = true;
    return 1;
}

static int move_cursor(VTermPos pos, VTermPos old, int visible, void *user)
{
    struct terminal *term = user;
    term->dirty[pos.row] = term->dirty[old.row] = true;
    term->cursor = pos;
    term->cursor_visible = visible;
    return 1;
}

static int property(VTermProp prop, VTermValue *value, void *user)
{
    struct terminal *term = user;
    if (prop == VTERM_PROP_CURSORVISIBLE) {
        term->cursor_visible = value->boolean;
        term->dirty[term->cursor.row] = true;
    }
    return 1;
}

static uint32_t rgb(struct terminal *term, VTermColor color)
{
    vterm_screen_convert_color_to_rgb(term->screen, &color);
    return (uint32_t)color.rgb.red << 16 | (uint32_t)color.rgb.green << 8 | color.rgb.blue;
}

static const uint8_t *glyph_for(uint32_t ch)
{
    if (ch < 128)
        return font[ch];
    if (ch == UINT32_MAX)
        return font[0]; /* continuation of a wide cell */
    for (unsigned i = 0; i < sizeof(cp437_upper) / sizeof(*cp437_upper); ++i)
        if (cp437_upper[i] == ch)
            return font[128 + i];
    return font['?'];
}

static void paint(struct terminal *term)
{
    vterm_screen_flush_damage(term->screen);
    for (unsigned row = 0; row < term->rows; ++row) {
        if (!term->dirty[row])
            continue;
        term->dirty[row] = false;
        for (unsigned col = 0; col < term->cols; ++col) {
            VTermScreenCell cell;
            vterm_screen_get_cell(term->screen, (VTermPos){row, col}, &cell);
            uint32_t ch = cell.chars[0];
            const uint8_t *glyph = glyph_for(ch);
            uint32_t ink = rgb(term, cell.attrs.reverse ? cell.bg : cell.fg);
            uint32_t paper = rgb(term, cell.attrs.reverse ? cell.fg : cell.bg);
            bool cursor = term->cursor_visible && row == (unsigned)term->cursor.row &&
                col == (unsigned)term->cursor.col;
            uint32_t *pixel = term->pixels + row * CELL_H * term->stride + col * CELL_W;
            for (unsigned y = 0; y < CELL_H; ++y, pixel += term->stride) {
                unsigned bits = (cell.attrs.conceal || !ch) ? 0 : glyph[y];
                if (cell.attrs.bold)
                    bits |= bits >> 1;
                if ((cursor || cell.attrs.underline) && y == CELL_H - 2)
                    bits = 255;
                for (unsigned x = 0; x < CELL_W; ++x)
                    pixel[x] = bits & (128 >> x) ? ink : paper;
            }
        }
    }
}

static int scroll(void)
{
    struct timespec next;
    if (clock_gettime(CLOCK_MONOTONIC, &next) != 0)
        return 1;
    for (unsigned line = 0;; ++line) {
        if (printf("%s\033[36m%08u\033[0m  the quick brown fox jumps over the lazy dog",
                   line ? "\n" : "", line) < 0 ||
            fflush(stdout) == EOF)
            return 1;
        next.tv_nsec += 100000000;
        if (next.tv_nsec >= 1000000000) {
            ++next.tv_sec;
            next.tv_nsec -= 1000000000;
        }
        int error;
        do {
            error = clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &next, NULL);
        } while (error == EINTR);
        if (error)
            return 1;
    }
}

static int session(struct terminal *term, int input)
{
    struct pollfd fds[] = {{term->master, POLLIN, 0}, {input, POLLIN, 0}};
    for (;;) {
        fds[0].events = POLLIN | (term->queued ? POLLOUT : 0);
        fds[1].events = term->queued ? 0 : POLLIN;
        if (poll(fds, 2, -1) < 0) {
            if (errno == EINTR)
                continue;
            return -1;
        }
        if (fds[0].revents & (POLLIN | POLLHUP | POLLERR)) {
            char output[4096];
            ssize_t n = read(term->master, output, sizeof(output));
            if (n == 0 || (n < 0 && errno == EIO))
                return 0; /* Linux PTY slave closed */
            if (n < 0 && errno != EAGAIN && errno != EINTR)
                return -1;
            if (n > 0) {
                vterm_input_write(term->vt, output, n);
                paint(term);
            }
        }
        if (fds[0].revents & POLLOUT) {
            ssize_t n = write(term->master, term->input_queue, term->queued);
            if (n < 0 && errno == EIO)
                return 0;
            if (n < 0 && errno != EAGAIN && errno != EINTR)
                return -1;
            if (n > 0) {
                term->queued -= n;
                memmove(term->input_queue, term->input_queue + n, term->queued);
            }
        }
        if (fds[1].revents) {
            struct input_event events[32];
            ssize_t n = read(input, events, sizeof(events));
            if (n < 0 && errno != EAGAIN && errno != EINTR)
                return -1;
            if (n == 0) {
                errno = ENODEV;
                return -1;
            }
            for (ssize_t i = 0; n > 0 && i < n / (ssize_t)sizeof(*events); ++i)
                key(term, &events[i]);
        }
        if (term->input_overflow) {
            errno = ENOBUFS;
            return -1;
        }
    }
}

int main(int argc, char **argv)
{
    if (argc > 2 || (argc == 2 && strcmp(argv[1], "scroll") != 0)) {
        fprintf(stderr, "Usage: fleet-terminal [scroll]\n");
        return 2;
    }
    struct terminal term = {0};
    if (framebuffer(&term) < 0) {
        perror("fleet-terminal: /dev/fb0");
        return 1;
    }
    int input = keyboard();
    if (input < 0) {
        perror("fleet-terminal: keyboard");
        return 1;
    }
    term.dirty = calloc(term.rows, sizeof(*term.dirty));
    term.vt = vterm_new(term.rows, term.cols);
    if (!term.dirty || !term.vt) {
        fprintf(stderr, "fleet-terminal: cannot allocate the terminal screen\n");
        return 1;
    }

    struct winsize size = {.ws_row = term.rows, .ws_col = term.cols};
    pid_t child = forkpty(&term.master, NULL, NULL, &size);
    if (child < 0) {
        perror("fleet-terminal: forkpty");
        return 1;
    }
    if (child == 0) {
        munmap(term.pixels, term.mapped_bytes);
        close(input);
        if (argc == 2)
            _exit(scroll());
        setenv("TERM", "xterm", 1);
        setenv("PS1", "fleet$ ", 1);
        execl("/bin/sh", "sh", "-i", (char *)NULL);
        perror("fleet-terminal: /bin/sh");
        _exit(127);
    }
    if (fcntl(term.master, F_SETFL, O_NONBLOCK) < 0) {
        perror("fleet-terminal: PTY");
        return 1;
    }

    vterm_set_utf8(term.vt, 1);
    term.screen = vterm_obtain_screen(term.vt);
    static const VTermScreenCallbacks callbacks = {
        .damage = damage, .movecursor = move_cursor, .settermprop = property,
    };
    vterm_screen_set_callbacks(term.screen, &callbacks, &term);
    vterm_screen_set_damage_merge(term.screen, VTERM_DAMAGE_ROW);
    vterm_screen_enable_altscreen(term.screen, 1);
    vterm_screen_reset(term.screen, 1);
    VTermColor fg, bg;
    vterm_color_rgb(&fg, FOREGROUND >> 16, (FOREGROUND >> 8) & 255, FOREGROUND & 255);
    vterm_color_rgb(&bg, BACKGROUND >> 16, (BACKGROUND >> 8) & 255, BACKGROUND & 255);
    vterm_screen_set_default_colors(term.screen, &fg, &bg);
    vterm_output_set_callback(term.vt, pty_input, &term);

    int result = session(&term, input);
    if (result < 0)
        perror("fleet-terminal: session");
    close(term.master);
    int status = 0;
    if (result == 0) {
        while (waitpid(child, &status, 0) < 0) {
            if (errno != EINTR) {
                perror("fleet-terminal: waitpid");
                return 1;
            }
        }
    }
    vterm_free(term.vt);
    free(term.dirty);
    return result < 0 || !WIFEXITED(status) ? 1 : WEXITSTATUS(status);
}
