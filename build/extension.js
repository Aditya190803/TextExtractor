/**
 * Text Extractor - GNOME Shell Extension
 * Extract text from screen regions using OCR
 * 
 * Simplified workflow:
 * 1. User presses shortcut (Super+Shift+T)
 * 2. Native screenshot UI opens (select area)
 * 3. Screenshot saved to ~/Pictures/Screenshots/TextExtractor/
 * 4. OCR extracts ALL text
 * 5. Text auto-copied to clipboard
 * 6. Notification shows result
 * 
 * Supported: GNOME Shell 48, 49, 50, and 51
 */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

const SHELL_SCREENSHOT_ONLY_MODE = 2;
const DEBUG_LOGS = false;
// How long to wait for one clipboard tool before giving up on it.
const CLIPBOARD_TIMEOUT_SECONDS = 5;

export default class TextExtractorExtension extends Extension {
    constructor(metadata) {
        super(metadata);
        this._settings = null;
        this._loadingIndicator = null;
        this._isProcessing = false;
        this._screenshotDir = null;
        this._cancellable = null;
        this._subprocess = null;
        this._clipboardTimeoutId = 0;
    }

    enable() {
        this._settings = this.getSettings();
        
        // Create screenshot directory
        this._ensureScreenshotDir();
        
        // Register keybinding
        this._registerKeybinding();
        
        // Watch for shortcut changes
        this._shortcutChangedId = this._settings.connect('changed::shortcut', () => {
            this._unregisterKeybinding();
            this._registerKeybinding();
        });
    }

    disable() {
        this._cancellable?.cancel();
        this._cancellable = null;

        Main.screenshotUI?.disconnectObject(this);

        // Remove loading indicator if showing
        this._hideLoadingIndicator();
        
        // Disconnect settings signal
        if (this._shortcutChangedId) {
            this._settings.disconnect(this._shortcutChangedId);
            this._shortcutChangedId = null;
        }
        
        // Unregister keybinding
        this._unregisterKeybinding();
        
        if (this._clipboardTimeoutId) {
            GLib.source_remove(this._clipboardTimeoutId);
            this._clipboardTimeoutId = 0;
        }

        this._settings = null;
        this._isProcessing = false;
    }

    _ensureScreenshotDir() {
        // Create ~/Pictures/Screenshots/TextExtractor/
        // get_user_special_dir() returns null when XDG user dirs aren't set up.
        const picturesDir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_PICTURES) ??
            GLib.build_filenamev([GLib.get_home_dir(), 'Pictures']);
        this._screenshotDir = GLib.build_filenamev([picturesDir, 'Screenshots', 'TextExtractor']);
        
        const dir = Gio.File.new_for_path(this._screenshotDir);
        if (!dir.query_exists(null)) {
            try {
                dir.make_directory_with_parents(null);
            } catch (e) {
                this._logError(`Failed to create directory: ${e.message}`);
            }
        }
    }

    _registerKeybinding() {
        Main.wm.addKeybinding(
            'shortcut',
            this._settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            this._onShortcutPressed.bind(this)
        );
    }

    _unregisterKeybinding() {
        Main.wm.removeKeybinding('shortcut');
    }

    _getOcrHelperPath() {
        const pathFromEnv = GLib.find_program_in_path('text-extractor-ocr');
        if (pathFromEnv) {
            return pathFromEnv;
        }

        const homeDir = GLib.get_home_dir();
        const fallbackPaths = [
            GLib.build_filenamev([homeDir, '.local', 'bin', 'text-extractor-ocr']),
            '/usr/local/bin/text-extractor-ocr',
            '/usr/bin/text-extractor-ocr',
        ];

        return fallbackPaths.find(path => GLib.file_test(path, GLib.FileTest.IS_EXECUTABLE)) ?? null;
    }

    _onShortcutPressed() {
        // Prevent triggering while already processing
        if (this._isProcessing) {
            return;
        }

        this._takeNativeScreenshot();
    }

    async _takeNativeScreenshot() {
        this._isProcessing = true;

        try {
            const result = await new Promise((resolve, reject) => {
                if (!Main.screenshotUI) {
                    reject(new Error('GNOME Shell screenshot UI is unavailable'));
                    return;
                }

                Main.screenshotUI.disconnectObject(this);
                Main.screenshotUI.connectObject(
                    'screenshot-taken', (_ui, file) => {
                        Main.screenshotUI.disconnectObject(this);
                        resolve(file?.get_uri?.() ?? null);
                    },
                    'closed', () => {
                        Main.screenshotUI.disconnectObject(this);
                        resolve(null);
                    },
                    this
                );

                this._openScreenshotUI(Main.screenshotUI).catch(error => {
                    Main.screenshotUI.disconnectObject(this);
                    reject(error);
                });
            });

            await this._processScreenshotUri(result);
        } catch (e) {
            this._logError(`Screenshot error: ${e.message}`);
            this._hideLoadingIndicator();
            this._isProcessing = false;
            this._showNotification('Screenshot Error', e.message);
        }
    }

    async _openScreenshotUI(screenshotUI) {
        // GNOME Shell may change this method signature across releases.
        // Try screenshot-only mode first, then retry without args.
        try {
            return await screenshotUI.open(SHELL_SCREENSHOT_ONLY_MODE);
        } catch (error) {
            const message = error?.message ?? '';
            const maybeSignatureChange = error instanceof TypeError ||
                message.includes('argument') ||
                message.includes('Arguments') ||
                message.includes('expected');

            if (!maybeSignatureChange) {
                throw error;
            }

            return await screenshotUI.open();
        }
    }

    _generateFilename() {
        const now = new Date();
        const timestamp = now.toISOString()
            .replace(/T/, '_')
            .replace(/:/g, '-')
            .replace(/\..+/, '');
        return `text-extract-${timestamp}.png`;
    }

    async _processScreenshotUri(result) {
        if (!result) {
            this._isProcessing = false;
            return;
        }

        // Show processing indicator
        this._showLoadingIndicator('Extracting text...');

        // Move screenshot into our folder and clean up the original copy so we
        // don't leave clutter in the default screenshots directory.
        const srcFile = result.includes('://')
            ? Gio.File.new_for_uri(result)
            : Gio.File.new_for_path(result);
        const destPath = GLib.build_filenamev([this._screenshotDir, this._generateFilename()]);
        const destFile = Gio.File.new_for_path(destPath);
        let finalPath = destPath;

        try {
            // Prefer move to avoid duplicates; fall back to copy.
            srcFile.move(destFile, Gio.FileCopyFlags.OVERWRITE, null, null);
        } catch (moveErr) {
            try {
                srcFile.copy(destFile, Gio.FileCopyFlags.OVERWRITE, null, null);
                // Remove the original screenshot once we have our copy.
                try {
                    srcFile.delete(null);
                } catch (deleteErr) {
                    this._logError(`Failed to delete screenshot: ${deleteErr.message}`);
                }
            } catch (copyErr) {
                this._logError(`Failed to copy screenshot: ${copyErr.message}`);
                finalPath = srcFile.get_path();
            }
        }

        // Fallback to source path if move/copy failed for any reason.
        if (!finalPath) {
            finalPath = srcFile.get_path();
        }

        if (!finalPath) {
            throw new Error('No valid screenshot path found after capture');
        }

        // Run OCR on the screenshot (either moved copy or original path).
        await this._runOCR(finalPath);
    }

    async _runOCR(imagePath) {
        try {
            const ocrHelperPath = this._getOcrHelperPath();
            const ocrLanguage = this._settings.get_string('ocr-language');
            
            if (!ocrHelperPath) {
                this._hideLoadingIndicator();
                this._isProcessing = false;
                this._showNotification('OCR Error', 'text-extractor-ocr is not installed. Re-run install.sh to install the helper and Tesseract automatically.');
                return;
            }
            
            // Create a new cancellable for this subprocess
            this._cancellable = new Gio.Cancellable();

            // Run OCR helper script
            this._subprocess = Gio.Subprocess.new(
                [ocrHelperPath, imagePath, ocrLanguage],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
            this._cancellable.connect(() => this._subprocess.force_exit());
            
            const [stdout, stderr] = await new Promise((resolve, reject) => {
                this._subprocess.communicate_utf8_async(null, this._cancellable, (subprocess, result) => {
                    try {
                        const [, stdoutStr, stderrStr] = subprocess.communicate_utf8_finish(result);
                        resolve([stdoutStr, stderrStr]);
                    } catch (e) {
                        reject(e);
                    }
                });
            });
            
            // Hide loading indicator
            this._hideLoadingIndicator();

            // Clear cancellable and subprocess references
            this._cancellable = null;
            this._subprocess = null;
            
            if (stdout && stdout.trim()) {
                try {
                    // Find JSON in output
                    let jsonStr = stdout.trim();
                    const jsonStart = jsonStr.indexOf('{');
                    if (jsonStart > 0) {
                        jsonStr = jsonStr.substring(jsonStart);
                    }
                    
                    const ocrResult = JSON.parse(jsonStr);
                    
                    if (ocrResult.success) {
                        // Extract ALL text from all lines
                        const lines = ocrResult.lines || [];
                        const allText = lines.map(line => line.text).join('\n');
                        
                        if (allText.trim()) {
                            // Copy to clipboard via external tool to avoid direct shell clipboard access.
                            const copied = await this._copyTextToClipboard(allText);
                            
                            // Show success notification
                            const lineCount = lines.length;
                            const charCount = allText.length;
                            this._showNotification(
                                'Text Extracted',
                                copied
                                    ? `${lineCount} line(s), ${charCount} characters copied to clipboard`
                                    : `${lineCount} line(s), ${charCount} characters extracted (could not copy to clipboard)`
                            );
                        } else {
                            this._showNotification('No Text Found', 'No text detected in the selected area');
                        }
                    } else {
                        this._logError(`OCR error: ${ocrResult.error}`);
                        this._showNotification('OCR Error', ocrResult.error || 'OCR processing failed');
                    }
                } catch (parseError) {
                    this._logError(`Failed to parse OCR result: ${parseError.message}`);
                    this._showNotification('OCR Error', 'Failed to parse OCR results');
                }
            } else {
                this._logError(`OCR produced no output. stderr: ${stderr}`);
                this._showNotification('OCR Error', stderr || 'OCR produced no output');
            }
            
            // Delete screenshot if save-screenshots is disabled
            this._cleanupScreenshot(imagePath);
            
            this._isProcessing = false;
            
        } catch (e) {
            this._cancellable = null;
            this._subprocess = null;
            this._logError(`OCR error: ${e.message}`);
            this._hideLoadingIndicator();
            this._isProcessing = false;
            this._showNotification('OCR Error', e.message);
        }
    }

    async _copyTextToClipboard(text) {
        const clipboardTools = [
            ['wl-copy'],
            ['xclip', '-selection', 'clipboard'],
            ['xsel', '--clipboard', '--input'],
        ];

        for (const command of clipboardTools) {
            if (!GLib.find_program_in_path(command[0])) {
                continue;
            }

            try {
                // wl-copy, xclip and xsel fork a background process that keeps
                // serving the clipboard. That child inherits stdout/stderr, so
                // piping them would make communicate() wait until the clipboard
                // changes hands. Send their output to /dev/null instead and only
                // wait for the foreground process to exit.
                const process = Gio.Subprocess.new(
                    command,
                    Gio.SubprocessFlags.STDIN_PIPE |
                    Gio.SubprocessFlags.STDOUT_SILENCE |
                    Gio.SubprocessFlags.STDERR_SILENCE
                );

                // A tool can also stay in the foreground without exiting, for
                // example wl-copy when the compositor won't give it focus. Stop
                // it after a while so the shortcut doesn't stay blocked.
                let timedOut = false;
                this._clipboardTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, CLIPBOARD_TIMEOUT_SECONDS, () => {
                    this._clipboardTimeoutId = 0;
                    timedOut = true;
                    process.force_exit();
                    return GLib.SOURCE_REMOVE;
                });

                try {
                    await new Promise((resolve, reject) => {
                        process.communicate_utf8_async(text, null, (_proc, result) => {
                            try {
                                process.communicate_utf8_finish(result);
                                resolve();
                            } catch (error) {
                                reject(error);
                            }
                        });
                    });
                } finally {
                    if (this._clipboardTimeoutId) {
                        GLib.source_remove(this._clipboardTimeoutId);
                        this._clipboardTimeoutId = 0;
                    }
                }

                if (timedOut) {
                    this._logError(`Clipboard command timed out (${command[0]}) after ${CLIPBOARD_TIMEOUT_SECONDS}s`);
                    continue;
                }

                if (process.get_successful()) {
                    return true;
                }

                // For example wl-copy on an X11 session: try the next tool.
                this._logError(`Clipboard command failed (${command[0]}): exit status ${process.get_exit_status()}`);
            } catch (error) {
                this._logError(`Clipboard command failed (${command[0]}): ${error.message}`);
            }
        }

        return false;
    }
    
    _cleanupScreenshot(imagePath) {
        // Check if user wants to keep screenshots
        if (this._settings && !this._settings.get_boolean('save-screenshots')) {
            try {
                const file = Gio.File.new_for_path(imagePath);
                if (file.query_exists(null)) {
                    file.delete(null);
                }
            } catch (e) {
                this._logError(`Failed to delete screenshot: ${e.message}`);
            }
        }
    }

    _logError(message) {
        if (DEBUG_LOGS) {
            console.error(`[TextExtractor] ${message}`);
        }
    }

    _showNotification(title, message) {
        // Check if notifications are enabled
        if (this._settings && this._settings.get_boolean('show-notification')) {
            Main.notify(title, message);
        }
    }
    
    _showLoadingIndicator(message) {
        this._hideLoadingIndicator();
        
        this._loadingIndicator = new St.BoxLayout({
            style: `
                background-color: rgba(0, 0, 0, 0.85);
                border-radius: 12px;
                padding: 16px 28px;
            `,
            // `vertical` was removed in GNOME Shell 51; `orientation` exists since 48.
            orientation: Clutter.Orientation.VERTICAL,
        });
        
        const label = new St.Label({
            text: message || 'Processing...',
            style: 'color: white; font-size: 14px; text-align: center;',
        });
        this._loadingIndicator.add_child(label);
        
        // Center on screen
        const monitor = Main.layoutManager.primaryMonitor;
        this._loadingIndicator.set_position(
            Math.floor(monitor.x + (monitor.width - 200) / 2),
            Math.floor(monitor.y + (monitor.height - 60) / 2)
        );
        
        Main.layoutManager.addTopChrome(this._loadingIndicator);
    }
    
    _hideLoadingIndicator() {
        if (this._loadingIndicator) {
            Main.layoutManager.removeChrome(this._loadingIndicator);
            this._loadingIndicator.destroy();
            this._loadingIndicator = null;
        }
    }

}
