// Checks the GitHub releases of JalaliTray4Gnome for a newer version and, when
// asked, downloads the release zip and unpacks it over the installed copy.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup?version=3.0';

const LATEST_URL = 'https://api.github.com/repos/dcenterd/JalaliTray4Gnome/releases/latest';
const ASSET_SUFFIX = '.shell-extension.zip';
const DOWNLOAD_PREFIX = 'https://github.com/dcenterd/JalaliTray4Gnome/releases/download/';

const parts = v => String(v).replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);

/** True when version `a` is newer than version `b` (e.g. "1.2.0" vs "1.1.1"). */
export function isNewer(a, b) {
    const x = parts(a);
    const y = parts(b);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
        const d = (x[i] ?? 0) - (y[i] ?? 0);
        if (d !== 0)
            return d > 0;
    }
    return false;
}

export class UpdateChecker {
    constructor() {
        this._cancellable = new Gio.Cancellable();
        this._session = new Soup.Session({timeout: 15, user_agent: 'jalali-calendar-gnome'});
    }

    destroy() {
        this._cancellable.cancel();
        this._session.abort();
        this._session = null;
    }

    /** Resolves to {version, url, zip} of the latest release (zip may be null); rejects on any failure. */
    latest() {
        return new Promise((resolve, reject) => {
            if (!this._session) {
                reject(new Error('checker destroyed'));
                return;
            }
            const msg = Soup.Message.new('GET', LATEST_URL);
            msg.get_request_headers().append('Accept', 'application/vnd.github+json');
            this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, this._cancellable,
                (session, res) => {
                    try {
                        const bytes = session.send_and_read_finish(res);
                        if (msg.get_status() !== Soup.Status.OK)
                            throw new Error(`HTTP ${msg.get_status()}`);
                        const json = JSON.parse(new TextDecoder().decode(bytes.get_data()));
                        if (typeof json?.tag_name !== 'string' || typeof json?.html_url !== 'string')
                            throw new Error('unexpected response');
                        const asset = (json.assets ?? []).find(a =>
                            typeof a?.browser_download_url === 'string' &&
                            a.browser_download_url.startsWith(DOWNLOAD_PREFIX) &&
                            a.browser_download_url.endsWith(ASSET_SUFFIX));
                        resolve({
                            version: json.tag_name.replace(/^v/i, ''),
                            url: json.html_url,
                            zip: asset?.browser_download_url ?? null,
                        });
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    /** Downloads `release.zip` and installs it over the current copy. Resolves when done. */
    async install(release) {
        if (!release?.zip)
            throw new Error('the release has no extension zip');
        const bytes = await this._download(release.zip);
        const dir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'jalali-calendar']);
        GLib.mkdir_with_parents(dir, 0o755);
        const path = GLib.build_filenamev([dir, `update-${release.version}${ASSET_SUFFIX}`]);
        GLib.file_set_contents(path, bytes.get_data());
        // Unpack over the current files rather than `gnome-extensions install --force`:
        // that first uninstalls the running copy through GNOME Shell, which removes
        // the indicator until the next login.
        const dest = GLib.build_filenamev([GLib.get_user_data_dir(), 'gnome-shell', 'extensions', UUID]);
        const staging = GLib.build_filenamev([dir, 'staging']);
        try {
            await run(['rm', '-rf', staging]);
            await run(['unzip', '-q', '-o', path, '-d', staging]);
            const [, meta] = GLib.file_get_contents(GLib.build_filenamev([staging, 'metadata.json']));
            if (JSON.parse(new TextDecoder().decode(meta)).uuid !== UUID)
                throw new Error('the zip is not this extension');
            GLib.mkdir_with_parents(dest, 0o755);
            await run(['cp', '-rT', staging, dest]);
        } finally {
            GLib.unlink(path);
            await run(['rm', '-rf', staging]).catch(() => {});
        }
        await run(['glib-compile-schemas', GLib.build_filenamev([dest, 'schemas'])]).catch(() => {});
        await installFonts(GLib.build_filenamev([dest, 'fonts']));
    }

    _download(url) {
        return new Promise((resolve, reject) => {
            if (!this._session) {
                reject(new Error('checker destroyed'));
                return;
            }
            const msg = Soup.Message.new('GET', url);
            this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, this._cancellable,
                (session, res) => {
                    try {
                        const bytes = session.send_and_read_finish(res);
                        if (msg.get_status() !== Soup.Status.OK)
                            throw new Error(`HTTP ${msg.get_status()}`);
                        resolve(bytes);
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }
}

const UUID = 'jalali-calendar@jalalitray4gnome';

function run(argv) {
    return new Promise((resolve, reject) => {
        try {
            const proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDERR_PIPE);
            proc.communicate_utf8_async(null, null, (p, res) => {
                try {
                    const [, , stderr] = p.communicate_utf8_finish(res);
                    if (p.get_successful())
                        resolve();
                    else
                        reject(new Error(`${argv[0]} failed: ${(stderr ?? '').trim()}`));
                } catch (e) {
                    reject(e);
                }
            });
        } catch (e) {
            reject(e);
        }
    });
}

/**
 * Copies the bundled .ttf files into the user's font folder when they are
 * missing there; GNOME Shell only sees fonts that fontconfig knows about.
 */
export async function installFonts(srcDir) {
    const fontsDir = GLib.build_filenamev([GLib.get_user_data_dir(), 'fonts']);
    let copied = false;
    try {
        const src = Gio.File.new_for_path(srcDir);
        const iter = src.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = iter.next_file(null))) {
            const name = info.get_name();
            if (!name.toLowerCase().endsWith('.ttf'))
                continue;
            const dest = Gio.File.new_for_path(GLib.build_filenamev([fontsDir, name]));
            if (dest.query_exists(null))
                continue;
            GLib.mkdir_with_parents(fontsDir, 0o755);
            src.get_child(name).copy(dest, Gio.FileCopyFlags.NONE, null, null);
            copied = true;
        }
    } catch (e) {
        console.debug(`[jalali-calendar] could not install fonts: ${e.message}`);
        return false;
    }
    if (copied)
        await run(['fc-cache', '-f', fontsDir]).catch(() => {});
    return copied;
}
