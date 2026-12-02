import fs from 'node:fs';
import path from 'node:path';

import express from 'express';
import _ from 'lodash';
import writeFileAtomic from 'write-file-atomic';
import bytes from 'bytes';

import { SETTINGS_FILE } from '../constants.js';
import { getConfigValue, generateTimestamp, removeOldBackupsAsync } from '../util.js';
import { getUserDirectories, ensureUserDirectoriesExist } from '../users.js';
import { checkForNewContent, CONTENT_TYPES } from './content-manager.js';
import { getFileNameValidationFunction } from '../middleware/validateFileName.js';

const ENABLE_EXTENSIONS = !!getConfigValue('extensions.enabled', true, 'boolean');
const ENABLE_EXTENSIONS_AUTO_UPDATE = !!getConfigValue('extensions.autoUpdate', true, 'boolean');
const ENABLE_ACCOUNTS = !!getConfigValue('enableUserAccounts', false, 'boolean');
const ENABLE_REQUEST_COMPRESSION = !!getConfigValue('performance.requestCompression.enabled', false, 'boolean');
const REQUEST_COMPRESSION_MIN = bytes.parse(getConfigValue('performance.requestCompression.minPayloadSize', '256kb'));
const REQUEST_COMPRESSION_MAX = bytes.parse(getConfigValue('performance.requestCompression.maxPayloadSize', '8mb'));
const REQUEST_COMPRESSION_TIMEOUT = Number(getConfigValue('performance.requestCompression.timeout', 3000, 'number'));

// 10 minutes
const AUTOSAVE_INTERVAL = 10 * 60 * 1000;

const MAX_AUTOSAVE_USERS = 200;
/**
 * Map of functions to trigger settings autosave for a user.
 * @type {Map<string, import('lodash').DebouncedFunc<() => Promise<void>>>}
 */
const AUTOSAVE_FUNCTIONS = new Map();
/** @type {Set<string>} Tracks users whose initial startup settings backup check has run */
const INITIAL_BACKUP_CHECKED = new Set();

/**
 * Triggers autosave for a user every 10 minutes.
 * @param {string} handle User handle
 * @returns {void}
 */
function triggerAutoSave(handle) {
    if (AUTOSAVE_FUNCTIONS.has(handle)) {
        const fn = AUTOSAVE_FUNCTIONS.get(handle);
        AUTOSAVE_FUNCTIONS.delete(handle);
        AUTOSAVE_FUNCTIONS.set(handle, fn);
        fn?.();
        return;
    }

    if (AUTOSAVE_FUNCTIONS.size >= MAX_AUTOSAVE_USERS) {
        const oldestKey = AUTOSAVE_FUNCTIONS.keys().next().value;
        if (oldestKey !== undefined) {
            const oldestFn = AUTOSAVE_FUNCTIONS.get(oldestKey);
            AUTOSAVE_FUNCTIONS.delete(oldestKey);
            Promise.resolve(oldestFn?.flush()).catch(() => { });
        }
    }

    const throttledAutoSave = _.throttle(() => backupUserSettings(handle, true), AUTOSAVE_INTERVAL);
    AUTOSAVE_FUNCTIONS.set(handle, throttledAutoSave);
    throttledAutoSave();
}

/**
 * Asynchronously reads and parses files from a directory without blocking the event loop.
 * @param {string} directoryPath Path to the directory
 * @param {string} fileExtension File extension
 * @returns {Promise<Array>} Parsed files
 */
async function readAndParseFromDirectory(directoryPath, fileExtension = '.json') {
    let entries;
    try {
        entries = await fs.promises.readdir(directoryPath);
    } catch {
        return [];
    }

    const files = entries
        .filter(x => path.parse(x).ext == fileExtension)
        .sort();

    const results = await Promise.all(files.map(async (item) => {
        try {
            const file = await fs.promises.readFile(path.join(directoryPath, item), 'utf-8');
            return fileExtension == '.json' ? JSON.parse(file) : file;
        } catch {
            return undefined;
        }
    }));

    return results.filter(x => x !== undefined);
}

/**
 * Gets a sort function for sorting strings.
 * @param {*} _
 * @returns {(a: string, b: string) => number} Sort function
 */
function sortByName(_) {
    return (a, b) => a.localeCompare(b);
}

/**
 * Gets backup file prefix for user settings.
 * @param {string} handle User handle
 * @returns {string} File prefix
 */
export function getSettingsBackupFilePrefix(handle) {
    return `settings_${handle}_`;
}

async function readPresetsFromDirectory(directoryPath, options = {}) {
    const {
        sortFunction,
        removeFileExtension = false,
        fileExtension = '.json',
    } = options;

    let entries;
    try {
        entries = await fs.promises.readdir(directoryPath);
    } catch {
        return { fileContents: [], fileNames: [] };
    }

    const files = entries.sort(sortFunction).filter(x => path.parse(x).ext == fileExtension);
    const loaded = await Promise.all(files.map(async (item) => {
        try {
            const file = await fs.promises.readFile(path.join(directoryPath, item), 'utf8');
            JSON.parse(file);
            return {
                content: file,
                name: removeFileExtension ? item.replace(/\.[^/.]+$/, '') : item,
            };
        } catch {
            console.warn(`${item} is not a valid JSON`);
            return null;
        }
    }));

    const fileContents = [];
    const fileNames = [];
    for (const entry of loaded) {
        if (entry) {
            fileContents.push(entry.content);
            fileNames.push(entry.name);
        }
    }

    return { fileContents, fileNames };
}

/**
 * Makes a backup of the user's settings file asynchronously.
 * @param {string} handle User handle
 * @param {boolean} preventDuplicates Prevent duplicate backups
 * @returns {Promise<void>}
 */
async function backupUserSettings(handle, preventDuplicates) {
    try {
        const userDirectories = getUserDirectories(handle);

        if (!fs.existsSync(userDirectories.root)) {
            return;
        }

        const backupFile = path.join(userDirectories.backups, `${getSettingsBackupFilePrefix(handle)}${generateTimestamp()}.json`);
        const sourceFile = path.join(userDirectories.root, SETTINGS_FILE);

        if (!fs.existsSync(sourceFile)) {
            return;
        }

        if (preventDuplicates && await isDuplicateBackup(handle, sourceFile)) {
            return;
        }

        await fs.promises.copyFile(sourceFile, backupFile);
        await removeOldBackupsAsync(userDirectories.backups, `settings_${handle}`);
    } catch (err) {
        console.error(`Could not backup settings file for ${handle}:`, err);
    }
}

/**
 * Checks if the backup would be a duplicate.
 * @param {string} handle User handle
 * @param {string} sourceFile Source file path
 * @returns {Promise<boolean>} True if the backup is a duplicate
 */
async function isDuplicateBackup(handle, sourceFile) {
    const latestBackup = await getLatestBackup(handle);
    if (!latestBackup) {
        return false;
    }
    return await areFilesEqual(latestBackup, sourceFile);
}

/**
 * Returns true if the two files are equal.
 * @param {string} file1 File path
 * @param {string} file2 File path
 * @returns {Promise<boolean>}
 */
async function areFilesEqual(file1, file2) {
    try {
        const [content1, content2] = await Promise.all([
            fs.promises.readFile(file1, 'utf8'),
            fs.promises.readFile(file2, 'utf8'),
        ]);
        return content1 === content2;
    } catch {
        return false;
    }
}

/**
 * Gets the latest backup file for a user.
 * @param {string} handle User handle
 * @returns {Promise<string|null>} Latest backup file. Null if no backup exists.
 */
async function getLatestBackup(handle) {
    const userDirectories = getUserDirectories(handle);
    let entries;
    try {
        entries = await fs.promises.readdir(userDirectories.backups);
    } catch {
        return null;
    }

    const prefix = getSettingsBackupFilePrefix(handle);
    const matching = entries.filter(x => x.startsWith(prefix));
    if (matching.length === 0) {
        return null;
    }

    const stats = await Promise.all(matching.map(async (name) => {
        try {
            const st = await fs.promises.stat(path.join(userDirectories.backups, name));
            return { name, ctime: st.ctimeMs };
        } catch {
            return null;
        }
    }));

    const latestBackup = stats.filter(Boolean).sort((a, b) => b.ctime - a.ctime)[0]?.name;
    if (!latestBackup) {
        return null;
    }
    return path.join(userDirectories.backups, latestBackup);
}

export const router = express.Router();

router.post('/save', async function (request, response) {
    try {
        const pathToSettings = path.join(request.user.directories.root, SETTINGS_FILE);
        await writeFileAtomic(pathToSettings, JSON.stringify(request.body, null, 4), 'utf8');
        triggerAutoSave(request.user.profile.handle);
        response.send({ result: 'ok' });
    } catch (err) {
        console.error(err);
        response.send(err);
    }
});

// Wintermute's code
router.post('/get', async (request, response) => {
    let settings;
    try {
        const handle = request.user.profile.handle;
        const pathToSettings = path.join(request.user.directories.root, SETTINGS_FILE);
        if (!fs.existsSync(pathToSettings)) {
            ensureUserDirectoriesExist(handle);
            await checkForNewContent([request.user.directories], [CONTENT_TYPES.SETTINGS, CONTENT_TYPES.THEME, CONTENT_TYPES.CHARACTER, CONTENT_TYPES.WORLD, CONTENT_TYPES.SPRITES]);
        }
        settings = await fs.promises.readFile(pathToSettings, 'utf8');

        if (!INITIAL_BACKUP_CHECKED.has(handle)) {
            INITIAL_BACKUP_CHECKED.add(handle);
            backupUserSettings(handle, true).catch(() => { });
        }
    } catch (e) {
        return response.sendStatus(500);
    }

    const dirs = request.user.directories;
    const [
        { fileContents: novelai_settings, fileNames: novelai_setting_names },
        { fileContents: openai_settings, fileNames: openai_setting_names },
        { fileContents: textgenerationwebui_presets, fileNames: textgenerationwebui_preset_names },
        { fileContents: koboldai_settings, fileNames: koboldai_setting_names },
        worldEntries,
        themes,
        movingUIPresets,
        quickReplyPresets,
        instruct,
        context,
        sysprompt,
        reasoning,
    ] = await Promise.all([
        readPresetsFromDirectory(dirs.novelAI_Settings, { sortFunction: sortByName(dirs.novelAI_Settings), removeFileExtension: true }),
        readPresetsFromDirectory(dirs.openAI_Settings, { sortFunction: sortByName(dirs.openAI_Settings), removeFileExtension: true }),
        readPresetsFromDirectory(dirs.textGen_Settings, { sortFunction: sortByName(dirs.textGen_Settings), removeFileExtension: true }),
        readPresetsFromDirectory(dirs.koboldAI_Settings, { sortFunction: sortByName(dirs.koboldAI_Settings), removeFileExtension: true }),
        fs.promises.readdir(dirs.worlds).catch(() => []),
        readAndParseFromDirectory(dirs.themes),
        readAndParseFromDirectory(dirs.movingUI),
        readAndParseFromDirectory(dirs.quickreplies),
        readAndParseFromDirectory(dirs.instruct),
        readAndParseFromDirectory(dirs.context),
        readAndParseFromDirectory(dirs.sysprompt),
        readAndParseFromDirectory(dirs.reasoning),
    ]);

    const world_names = worldEntries
        .filter(file => path.extname(file).toLowerCase() === '.json')
        .sort((a, b) => a.localeCompare(b))
        .map(item => path.parse(item).name);

    response.send({
        settings,
        koboldai_settings,
        koboldai_setting_names,
        world_names,
        novelai_settings,
        novelai_setting_names,
        openai_settings,
        openai_setting_names,
        textgenerationwebui_presets,
        textgenerationwebui_preset_names,
        themes,
        movingUIPresets,
        quickReplyPresets,
        instruct,
        context,
        sysprompt,
        reasoning,
        enable_extensions: ENABLE_EXTENSIONS,
        enable_extensions_auto_update: ENABLE_EXTENSIONS_AUTO_UPDATE,
        enable_accounts: ENABLE_ACCOUNTS,
        community_prompt: (() => {
            const enabled = !!getConfigValue('communityPrompt.enabled', false, 'boolean');
            return {
                enabled,
                loginJumpUrl: enabled ? String(getConfigValue('communityPrompt.loginJumpUrl', '') ?? '').trim() : '',
                popupMessage: enabled ? String(getConfigValue('communityPrompt.popupMessage', '') ?? '').trim() : '',
                errorContactPrompt: enabled ? String(getConfigValue('communityPrompt.errorContactPrompt', '') ?? '').trim() : '',
            };
        })(),
        request_compression: {
            enabled: ENABLE_REQUEST_COMPRESSION,
            minPayloadSize: REQUEST_COMPRESSION_MIN || 0,
            maxPayloadSize: REQUEST_COMPRESSION_MAX || 0,
            timeout: REQUEST_COMPRESSION_TIMEOUT || 0,
        },
    });
});

router.post('/get-snapshots', async (request, response) => {
    try {
        const snapshots = fs.readdirSync(request.user.directories.backups);
        const userFilesPattern = getSettingsBackupFilePrefix(request.user.profile.handle);
        const userSnapshots = snapshots.filter(x => x.startsWith(userFilesPattern));

        const result = userSnapshots.map(x => {
            const stat = fs.statSync(path.join(request.user.directories.backups, x));
            return { date: stat.ctimeMs, name: x, size: stat.size };
        });

        response.json(result);
    } catch (error) {
        console.error(error);
        response.sendStatus(500);
    }
});

router.post('/load-snapshot', getFileNameValidationFunction('name'), async (request, response) => {
    try {
        const userFilesPattern = getSettingsBackupFilePrefix(request.user.profile.handle);

        if (!request.body.name || !request.body.name.startsWith(userFilesPattern)) {
            return response.status(400).send({ error: 'Invalid snapshot name' });
        }

        const snapshotName = request.body.name;
        const snapshotPath = path.join(request.user.directories.backups, snapshotName);

        if (!fs.existsSync(snapshotPath)) {
            return response.sendStatus(404);
        }

        const content = fs.readFileSync(snapshotPath, 'utf8');

        response.send(content);
    } catch (error) {
        console.error(error);
        response.sendStatus(500);
    }
});

router.post('/make-snapshot', async (request, response) => {
    try {
        await backupUserSettings(request.user.profile.handle, false);
        response.sendStatus(204);
    } catch (error) {
        console.error(error);
        response.sendStatus(500);
    }
});

router.post('/restore-snapshot', getFileNameValidationFunction('name'), async (request, response) => {
    try {
        const userFilesPattern = getSettingsBackupFilePrefix(request.user.profile.handle);

        if (!request.body.name || !request.body.name.startsWith(userFilesPattern)) {
            return response.status(400).send({ error: 'Invalid snapshot name' });
        }

        const snapshotName = request.body.name;
        const snapshotPath = path.join(request.user.directories.backups, snapshotName);

        if (!fs.existsSync(snapshotPath)) {
            return response.sendStatus(404);
        }

        const pathToSettings = path.join(request.user.directories.root, SETTINGS_FILE);
        await fs.promises.rm(pathToSettings, { force: true });
        await fs.promises.copyFile(snapshotPath, pathToSettings);

        response.sendStatus(204);
    } catch (error) {
        console.error(error);
        response.sendStatus(500);
    }
});

/**
 * Initializes the settings endpoint (backups are now performed lazily per active user on first load).
 */
export async function init() {
    // No-op on startup to avoid scanning hundreds of inactive user directories at boot.
}
