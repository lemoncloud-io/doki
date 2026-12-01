#!/usr/bin/env node
// self-deploy — one-file deploy command for the self-deploy harness (SPEC.md). Node built-ins only.
import { createHash, createHmac } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs as parseNodeArgs, promisify } from 'node:util';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

// ---------------------------------------------------------------- errors

/** True when this file is the script node was started with (not imported by a test). */
const isMain = (() => {
    try {
        return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
    } catch {
        return false;
    }
})();

/**
 * Double-quotes a path that has a space, so a printed command line can be pasted as is.
 * ponytail: quotes only for whitespace; a path with `"`, `$` or a backtick is not escaped.
 * @param {string} p
 * @returns {string}
 */
const shellArg = p => (/\s/.test(p) ? `"${p}"` : p);

/** How this script was invoked; every next-step command line starts with it (`self-deploy` is not on PATH). */
const INVOKE = `node ${shellArg(isMain ? process.argv[1] : fileURLToPath(import.meta.url))}`;

/** Lead-in of a next-step line that says: run nothing, change nothing, give the user this message (SKILL § 4). */
const STOP = 'Stop and tell the user:';

/** A planned stop: exit `code` and the stderr line `failed: <stage> <reason>` (SPEC § 3.6). */
export class ExitError extends Error {
    /**
     * @param {1|2|3} code exit code (SPEC § 1)
     * @param {string} stage `input` · `doctor` · `find` · `check` · `static`
     * @param {string} reason fixed reason code from SPEC § 3.6
     * @param {string} message what is wrong and what to do next
     */
    constructor(code, stage, reason, message) {
        super(message);
        this.code = code;
        this.stage = stage;
        this.reason = reason;
    }
}

/**
 * @param {string} reason
 * @param {string} message
 * @returns {ExitError}
 */
const inputError = (reason, message) => new ExitError(2, 'input', reason, message);

// ---------------------------------------------------------------- args

const COMMANDS = ['up', 'doctor', 'find', 'check', 'static', 'config', 'build', 'site', 'login'];
const STAGES = ['dev', 'prod'];
const REGION_RE = /^[a-z]{2}(-[a-z]+)+-\d$/;
const MAX_HTML_BYTES = 4_000_000;
const DEFAULT_REGION = 'ap-northeast-2';

/**
 * @param {string[]} argv arguments after the script path
 * @returns {{ command: string, target?: string, project?: string, stage: string, stageGiven: boolean, region: string, resume?: string, replace: boolean, dist?: string }}
 */
export const parseArgs = argv => {
    const parsed = (() => {
        try {
            return parseNodeArgs({
                args: argv,
                allowPositionals: true,
                options: {
                    project: { type: 'string' },
                    stage: { type: 'string' },
                    region: { type: 'string', default: DEFAULT_REGION },
                    resume: { type: 'string' },
                    replace: { type: 'boolean', default: false },
                    dist: { type: 'string' },
                },
            });
        } catch (e) {
            throw inputError('bad-input', `${e.message}.\nRun: ${INVOKE} <${COMMANDS.join('|')}> [target] --project <name> [--stage prod] [--region ap-northeast-2] [--replace] [--dist <folder>]`);
        }
    })();
    const [command, target, ...extra] = parsed.positionals;
    const { project, region, resume, replace, dist } = parsed.values;
    // `stageGiven` lets an earlier deploy's stage win over the default (follow-up 2).
    const stageGiven = parsed.values.stage !== undefined;
    const stage = parsed.values.stage ?? 'prod';
    if (!COMMANDS.includes(command))
        throw inputError('bad-input', `unknown command "${command ?? ''}".\nUse one of: ${COMMANDS.join(', ')}`);
    if (extra.length) throw inputError('bad-input', `too many arguments: ${extra.join(' ')}.\nPass one target only.`);
    // No suggested stage: picking one is the user's call (I3).
    if (!STAGES.includes(stage))
        throw inputError('bad-input', `--stage must be dev or prod, got "${stage}".\n${STOP} the requested stage "${stage}" is not one this deploy knows, so nothing was deployed.`);
    if (!REGION_RE.test(region)) throw inputError('bad-input', `--region "${region}" is not an AWS region.\nRe-run with --region ap-northeast-2.`);
    // `dist` only when given: the shape of every other command's result stays as it was.
    return { command, target, project, stage, stageGiven, region, resume, replace, ...(dist !== undefined && { dist }) };
};

// ---------------------------------------------------------------- names

/**
 * Project name per SPEC § 4.1: lowercase, other characters to `-`, `-api` suffix when `api`.
 * @param {string} raw package name, folder name or user input
 * @param {{ api: boolean }} opts `api: false` for stage ① (skips the `-api` step)
 * @returns {string}
 */
export const projectName = (raw, { api }) => {
    const base = String(raw).toLowerCase().replace(/[^a-z0-9-]/g, '-');
    const name = api && !base.endsWith('-api') ? `${base}-api` : base;
    // The name without `-api` is the first part of the site folder, the deployId: 2 to 39 characters (CDN.md § 5.1).
    const id = name.replace(/-api$/, '');
    if (id.length < 2) throw inputError('bad-project', `project name "${name}" needs at least two characters before any -api ending.\nChoose a longer --project name.`);
    if (id.length > 39) throw inputError('bad-project', `project name "${name}" is longer than 39 characters before any -api ending.\nChoose a shorter --project name.`);
    if (name.length > 40) throw inputError('bad-project', `project name "${name}" is longer than 40 characters.\nChoose a shorter --project name.`);
    if (name.startsWith('eureka-deploy')) throw inputError('bad-project', `project name "${name}" must not start with eureka-deploy.\nChoose another --project name.`);
    if (!/^[a-z][a-z0-9-]*$/.test(name)) throw inputError('bad-project', `project name "${name}" must start with a letter and use only a-z, 0-9 and -.\nChoose another --project name.`);
    return name;
};

/**
 * Folder of one project, stage and region on the shared site (CDN.md § 5.1), with no leading or trailing `/`.
 * @param {string} deployId `resolve-names` output `deployId` (not the round id from `begin`)
 * @param {string} stage
 * @param {string} region
 * @returns {string}
 */
export const folderFor = (deployId, stage, region) => `${deployId}/${stage}/${region}`;

// ---------------------------------------------------------------- credentials

const PROFILE = 'dou-deploy';
const run = promisify(execFile);
const MIN_AWS_CLI = [2, 32, 0];
const AWS_INSTALL = 'With Homebrew: brew install awscli. Otherwise: https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html';

/**
 * First `aws` on PATH whose version is MIN_AWS_CLI or later. An older one earlier on PATH is skipped, not used (SPEC § 2.1).
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<{ bin?: string, version?: string, seen: { bin: string, version?: string }[] }>} `seen` lists the older ones
 */
export const findAws = async env =>
    [...new Set(String(env.PATH ?? '').split(path.delimiter).filter(Boolean))].reduce(async (acc, dir) => {
        const prev = await acc;
        const bin = path.join(dir, 'aws');
        if (prev.bin || !(await fs.access(bin, fs.constants.X_OK).then(() => true, () => false))) return prev;
        const out = await run(bin, ['--version'], { env, timeout: DEFAULT_TIMEOUT_MS }).then(r => `${r.stdout}${r.stderr}`, () => '');
        const have = /aws-cli\/(\d+)\.(\d+)\.(\d+)/.exec(out)?.slice(1).map(Number);
        const newEnough = have && have.reduce((cmp, n, i) => cmp || Math.sign(n - MIN_AWS_CLI[i]), 0) >= 0;
        return newEnough ? { bin, version: have.join('.'), seen: prev.seen } : { seen: [...prev.seen, { bin, version: have?.join('.') }] };
    }, Promise.resolve({ seen: [] }));

/**
 * `tool-missing` when no `aws` on PATH is new enough; names each older one with its path.
 * @param {{ bin: string, version?: string }[]} seen
 * @param {string} stage
 * @returns {ExitError}
 */
const awsMissing = (seen, stage) => {
    const want = MIN_AWS_CLI.join('.');
    const found = seen.length ? `AWS CLI on PATH is older than ${want}: ${seen.map(s => `${s.bin} ${s.version ?? '(no version)'}`).join(', ')}` : 'AWS CLI is not on PATH';
    return new ExitError(1, stage, 'tool-missing', `${found}.\n${STOP} AWS CLI ${want} or later is needed to sign in. ${AWS_INSTALL}`);
};

/** The next-step line of `no-credentials` and `login-required`: the agent runs it, then the command that stopped. */
const LOGIN_LINE = `Run: ${INVOKE} login, then re-run this command.`;

/**
 * Credentials in SPEC § 2.6 order: env keys first, else profile `dou-deploy` through the AWS CLI.
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<{ source: 'env'|'profile', accessKeyId: string, secretAccessKey: string, sessionToken?: string }>}
 */
export const loadCredentials = async env => {
    if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY)
        return { source: 'env', accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, sessionToken: env.AWS_SESSION_TOKEN || undefined };
    const login = LOGIN_LINE;
    const aws = await findAws(env);
    if (!aws.bin) throw awsMissing(aws.seen, 'doctor');
    const stdout = await run(aws.bin, ['configure', 'export-credentials', '--profile', PROFILE, '--format', 'process'], { env, timeout: 35000 }).then(
        r => r.stdout,
        e => {
            if (e.killed) throw new ExitError(1, 'doctor', 'tool-missing', `${aws.bin} did not answer within 35 s.\n${STOP} AWS CLI at ${aws.bin} did not answer; check that installation.`);
            if (/could not be found/i.test(String(e.stderr))) throw new ExitError(1, 'doctor', 'no-credentials', `no AWS keys in the environment and no profile ${PROFILE}.\n${login}`);
            throw new ExitError(1, 'doctor', 'login-required', `profile ${PROFILE} has no valid login.\n${login}`);
        },
    );
    const c = (() => {
        try {
            return JSON.parse(stdout);
        } catch {
            return undefined;
        }
    })();
    if (!c?.AccessKeyId || !c?.SecretAccessKey) throw new ExitError(1, 'doctor', 'login-required', `profile ${PROFILE} gave no usable keys.\n${login}`);
    return { source: 'profile', accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken || undefined };
};

// ---------------------------------------------------------------- sigv4

/**
 * RFC 3986 encoding used by SigV4.
 * @param {string} s
 * @returns {string}
 */
const uriEncode = s => encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * @param {string|Buffer} data
 * @returns {string}
 */
const sha256Hex = data => createHash('sha256').update(data).digest('hex');

/**
 * @param {string|Buffer} key
 * @param {string} data
 * @returns {Buffer}
 */
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

/**
 * Signs a request with SigV4 and returns every header to send (lowercase keys, `host` included).
 * Canonical path = each segment of the sent path URI-encoded once more (`@` → `%40`), as the AWS SDK does for
 * non-S3 services. `x-amz-content-sha256` is added only when there is a body: the SDK adds it, the AWS doc vector has none.
 * @param {{ method: string, url: string, headers?: Record<string,string>, body?: string, service: string, region: string,
 *   credentials: { accessKeyId: string, secretAccessKey: string, sessionToken?: string }, now?: Date }} r
 * @returns {Record<string,string>}
 */
export const signRequest = ({ method, url, headers = {}, body, service, region, credentials, now = new Date() }) => {
    const u = new URL(url);
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const date = amzDate.slice(0, 8);
    const payloadHash = sha256Hex(body ?? '');
    const all = {
        ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])),
        host: u.host,
        'x-amz-date': amzDate,
        ...(body === undefined ? {} : { 'x-amz-content-sha256': payloadHash }),
        ...(credentials.sessionToken ? { 'x-amz-security-token': credentials.sessionToken } : {}),
    };
    const names = Object.keys(all).sort();
    const signedHeaders = names.join(';');
    const canonicalHeaders = names.map(k => `${k}:${all[k].trim().replace(/\s+/g, ' ')}\n`).join('');
    const canonicalPath = u.pathname.split('/').map(uriEncode).join('/') || '/';
    const canonicalQuery = [...u.searchParams]
        .map(([k, v]) => [uriEncode(k), uriEncode(v)])
        .sort(([ak, av], [bk, bv]) => (ak === bk ? (av < bv ? -1 : 1) : ak < bk ? -1 : 1))
        .map(([k, v]) => `${k}=${v}`)
        .join('&');
    const canonicalRequest = [method.toUpperCase(), canonicalPath, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
    const scope = `${date}/${region}/${service}/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
    const key = [date, region, service, 'aws4_request'].reduce(hmac, `AWS4${credentials.secretAccessKey}`);
    const signature = createHmac('sha256', key).update(stringToSign).digest('hex');
    return {
        ...all,
        authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
};

// ---------------------------------------------------------------- context

const DEFAULT_TIMEOUT_MS = 35000;
// How long one run waits for the folder address to serve the upload, and the gap between its GETs (CDN.md § 5.4).
export const DEFAULT_WAIT_MS = 60000;
const DEFAULT_POLL_MS = 1000;
// Total time of one invocation from process start, so it ends (resumably) inside an agent's 120 s tool limit (I2).
export const DEFAULT_BUDGET_MS = 100000;
// The wait for the address stops when less than this is left: the reserve for `end`.
export const END_RESERVE_MS = 5000;

/**
 * Milliseconds left of this invocation's budget; unbounded for a context without a deadline (in-process tests).
 * @param {{ deadline?: number }} ctx
 * @returns {number}
 */
const timeLeft = ctx => (ctx.deadline ?? Infinity) - Date.now();

/**
 * Timeout of one request: the request limit, cut to the budget left after `reserveMs` (at least 1 ms).
 * @param {{ deadline?: number, timeoutMs: number }} ctx
 * @param {number} [reserveMs]
 * @returns {number}
 */
const requestMs = (ctx, reserveMs = 0) => Math.max(1, Math.floor(Math.min(ctx.timeoutMs, timeLeft(ctx) - reserveMs)));

/**
 * Settings folder: `SELF_DEPLOY_HOME`, else `~/.dou-deploy` (SPEC § 2.4).
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
const homeDir = env => env.SELF_DEPLOY_HOME || path.join(os.homedir(), '.dou-deploy');

/**
 * @typedef {{ credentials: { source?: string, accessKeyId: string, secretAccessKey: string, sessionToken?: string },
 *   region: string, fake?: string, home: string, fetch: typeof fetch, timeoutMs: number, minNode?: number, waitMs?: number, pollMs?: number,
 *   deadline?: number, budgetMs?: number }} Ctx `deadline` is the epoch ms this invocation's budget ends; `budgetMs` its length
 */

/**
 * Everything a command needs to call AWS or the fake (SPEC § 2.7).
 * @param {NodeJS.ProcessEnv} env
 * @param {{ region: string }} opts
 * @returns {Promise<Ctx>}
 */
export const makeContext = async (env, { region }) => ({
    credentials: await loadCredentials(env),
    region,
    fake: env.SELF_DEPLOY_FAKE ? env.SELF_DEPLOY_FAKE.replace(/\/+$/, '') : undefined,
    home: homeDir(env),
    fetch: globalThis.fetch,
    timeoutMs: Number(env.SELF_DEPLOY_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS,
    // ponytail: test and lab knob — the dev machine runs Node 22, doctor's floor is 24 (SPEC § 2.1). Honoured only with the fake.
    minNode: env.SELF_DEPLOY_FAKE ? Number(env.SELF_DEPLOY_MIN_NODE) || undefined : undefined,
    // Test and lab knobs for the wait for the folder address (CDN.md § 5.4), honoured only with the fake.
    waitMs: (env.SELF_DEPLOY_FAKE && Number(env.SELF_DEPLOY_WAIT_MS)) || DEFAULT_WAIT_MS,
    pollMs: (env.SELF_DEPLOY_FAKE && Number(env.SELF_DEPLOY_POLL_MS)) || DEFAULT_POLL_MS,
    // Budget counted from process start; SELF_DEPLOY_BUDGET_MS only with the fake (I2).
    budgetMs: (env.SELF_DEPLOY_FAKE && Number(env.SELF_DEPLOY_BUDGET_MS)) || DEFAULT_BUDGET_MS,
    deadline: performance.timeOrigin + ((env.SELF_DEPLOY_FAKE && Number(env.SELF_DEPLOY_BUDGET_MS)) || DEFAULT_BUDGET_MS),
});

/**
 * The URL to call for a service. With `ctx.fake` everything goes to the fake (SPEC § 2.7); this, `endpointFor` and
 * `siteUrlFor` are the only fork. `sts` → the full STS URL to POST to. `apigateway` → base URL without a trailing slash
 * (append `/restapis?limit=500`). `cloudfront` → base URL of the global CloudFront API (append `/2020-05-31/…`).
 * @param {Ctx} ctx
 * @param {'sts'|'apigateway'|'cloudfront'} service
 * @returns {string}
 */
export const hostFor = (ctx, service) => {
    if (service === 'sts') return ctx.fake ? `${ctx.fake}/sts` : `https://sts.${ctx.region}.amazonaws.com/`;
    if (service === 'cloudfront') return ctx.fake ? `${ctx.fake}/cloudfront` : 'https://cloudfront.amazonaws.com';
    return ctx.fake ?? `https://apigateway.${ctx.region}.amazonaws.com`;
};

/**
 * Public address of a folder on the shared site (CDN.md § 5.1). The fake serves plain http and its domain holds a path.
 * @param {Ctx} ctx
 * @param {{ domain: string }} site
 * @param {string} folder `<deployId>/<stage>/<region>`
 * @returns {string}
 */
export const siteUrlFor = (ctx, site, folder) => `${ctx.fake ? 'http' : 'https'}://${site.domain}/${folder}/`;

/**
 * Installer endpoint for an API id and stage (SPEC § 2.4 step 5).
 * @param {Ctx} ctx
 * @param {string} apiId
 * @param {string} stage
 * @returns {string}
 */
export const endpointFor = (ctx, apiId, stage) =>
    ctx.fake ? `${ctx.fake}/${stage}` : `https://${apiId}.execute-api.${ctx.region}.amazonaws.com/${stage}`;

/**
 * Reads `config.json` written by `find`. Missing or unusable → `find no-installer`.
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<{ endpoint: string, account: string, site?: { bucket: string, distributionId: string, domain: string } }>}
 */
const readConfig = async env => {
    const c = await fs
        .readFile(path.join(homeDir(env), 'config.json'), 'utf8')
        .then(JSON.parse)
        .catch(() => undefined);
    if (!c?.endpoint || !c?.account)
        throw new ExitError(1, 'find', 'no-installer', `no installer endpoint is saved in config.json.\nRun: ${INVOKE} find, then re-run this command.`);
    return c;
};

// ---------------------------------------------------------------- tool calls

const INSTALLER_ERROR_RE = /^(\d{3}) [A-Z][A-Z ]*/;

/**
 * Exit 3: the call may or may not have run (SPEC § 2.6).
 * @param {string} tool
 * @param {string} what
 * @returns {ExitError}
 */
const unknownOutcome = (tool, what) =>
    new ExitError(3, 'static', 'unknown-outcome', `${tool}: ${what}; the outcome is unknown.\nDo not re-run. Stop and tell the operator; the receipt is under .dou-deploy/.`);

/**
 * Signed `POST <endpoint>/tools/<tool>` (SPEC § 2.6). Returns a tool result, or for a non-2xx answer
 * `{ http, error: { from: 'installer'|'gateway', message } }` (no `status`). `message` is the server text: match on it, never print it.
 * Throws `ExitError(3)` on timeout / network failure, a gateway 5xx, or a 2xx that is not a JSON tool result.
 * @param {Ctx} ctx
 * @param {string} endpoint installer endpoint, e.g. `https://<id>.execute-api.<region>.amazonaws.com/<stage>`
 * @param {string} tool `name@version`
 * @param {object} input request body
 * @param {{ deployId?: string }} [opts] adds `?deployId=` for calls inside a round
 * @returns {Promise<{ http: number, status?: string, verified?: boolean, output?: any, error?: any }>}
 */
export const callTool = async (ctx, endpoint, tool, input, { deployId } = {}) => {
    const url = `${endpoint}/tools/${tool}${deployId ? `?deployId=${encodeURIComponent(deployId)}` : ''}`;
    const body = JSON.stringify(input);
    // `host` is signed but set by fetch itself.
    const { host, ...headers } = signRequest({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json' },
        body,
        service: 'execute-api',
        region: ctx.region,
        credentials: ctx.credentials,
    });
    const ms = requestMs(ctx);
    const { http, text } = await ctx
        .fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(ms) })
        .then(async r => ({ http: r.status, text: await r.text() }))
        .catch(() => {
            throw unknownOutcome(tool, `no answer within ${ms} ms`);
        });
    const json = (() => {
        try {
            return JSON.parse(text);
        } catch {
            return undefined;
        }
    })();
    const is2xx = http >= 200 && http < 300;
    if (is2xx && typeof json?.status === 'string' && typeof json?.verified === 'boolean')
        return { http, status: json.status, verified: json.verified, output: json.output, error: json.error };
    if (is2xx) throw unknownOutcome(tool, `HTTP ${http} without a tool result`);
    const m = INSTALLER_ERROR_RE.exec(text);
    const from = m && Number(m[1]) === http ? 'installer' : 'gateway';
    if (from === 'gateway' && http >= 500) throw unknownOutcome(tool, `the gateway answered HTTP ${http}`);
    return { http, error: { from, message: text } };
};

/**
 * @param {{ status?: string, verified?: boolean }} res
 * @returns {boolean}
 */
const passed = res => res.status === 'succeeded' && res.verified === true;

/**
 * A read call before `begin` failed: nothing was written, so it is exit 1 in that call's stage, never 3 (SPEC § 2.6 last row).
 * @param {string} stage `doctor` · `find` · `check` · `static`
 * @param {string} what the call, e.g. `GET /tools`
 * @param {number} http the answer's status, 0 when there was none
 * @returns {ExitError}
 */
const readFailed = (stage, what, http) =>
    http === 403
        ? new ExitError(1, stage, 'forbidden', `${what}: this IAM user may not make this call.\n${STOP} the AWS user lacks permission for ${what}; the key issuer must grant it.`)
        : new ExitError(1, stage, 'tool-failed', `${what}: ${http ? `HTTP ${http} or a failed answer` : 'no answer'}; nothing was written.\n${STOP} ${what} failed, so nothing was deployed.`);

/**
 * `.catch` handler for a `callTool` read: its exit 3 (no answer, gateway 5xx, not a tool result) becomes `readFailed`.
 * @param {string} stage
 * @param {string} tool
 * @returns {(e: unknown) => never}
 */
const asReadFailure = (stage, tool) => e => {
    throw e instanceof ExitError && e.code === 3 ? readFailed(stage, tool, 0) : e;
};

// ---------------------------------------------------------------- static

const TOOL = {
    names: 'lemon.deploy.resolve-names@1',
    begin: 'lemon.deploy.begin@1',
    put: 'aws.s3.put-object@1',
    sync: 'aws.s3.sync-archive@1',
    end: 'lemon.deploy.end@1',
    invalidation: 'aws.cloudfront.create-invalidation@1',
};
const OBJECT_KEY = 'index.html';
// `resolve-names` output `deployId`, the first part of the folder (CDN.md § 5.1 row 1).
const DEPLOY_ID_RE = /^[a-z0-9][a-z0-9-]{1,38}$/;

// Every reason whose next step is "tell the user and stop" (SPEC § 3.6) leads with STOP and names no command (I2).
const NEXT = {
    forbidden: `this IAM user may not call the installer.\n${STOP} the AWS user lacks permission to call the deploy installer; the key issuer must grant it.`,
    'no-state-store': `the installer has no deploy state store.\n${STOP} the deploy installer cannot record deploys; the operator must configure its state store.`,
    locked: 'another round holds this project and stage.\nWait for it to end or expire, then re-run.',
    'stage-rejected': `the installer does not accept this stage.\n${STOP} the deploy installer refused this stage, so nothing was deployed.`,
    'begin-failed': `opening the deploy round failed.\n${STOP} the deploy could not start; the receipt under .dou-deploy/ names the failed step.`,
    'site-refused': `the installer refused to write to the shared site.\n${STOP} the deploy installer refused to write to the shared site (it is not marked as managed, or a limit was hit), so the page was not deployed.`,
    'invalidation-timeout': `the site address did not serve the new file in time; the round was closed.\n${STOP} the file was uploaded but the site address does not show it yet; it may show once the cache invalidation finishes, and running the deploy again later is safe.`,
    'tool-failed': `the step failed.\n${STOP} the deploy failed at this step and was closed; the receipt under .dou-deploy/ names the failed step.`,
};

/**
 * @param {string} tool
 * @param {keyof typeof NEXT} reason
 * @returns {ExitError}
 */
const fail = (tool, reason) => new ExitError(1, 'static', reason, `${tool}: ${NEXT[reason]}`);

/**
 * Reason code for a failed answer (SPEC § 2.6 table, ruling R-ERR).
 * @param {string} tool
 * @param {{ http: number, status?: string, error?: any }} res
 * @returns {keyof typeof NEXT}
 */
const failReason = (tool, res) => {
    const answered = res.status !== undefined;
    const installer = !answered && res.error.from === 'installer';
    if (!answered && !installer && res.http === 403) return 'forbidden';
    // An installer refusal comes as a text error whose status is its prefix, or — when run() threw it — as HTTP 200
    // `failed` with the same `<status> <WORD> - …` message (eureka-deploy-api origin/v5 invoke-tool.ts, carry 3, M3).
    const message = String(res.error?.message ?? '');
    const code = installer ? res.http : res.status === 'failed' ? Number(INSTALLER_ERROR_RE.exec(message)?.[1]) : undefined;
    if (tool === TOOL.begin) {
        if (code === 503) return 'no-state-store';
        if (code === 409) return 'locked';
        if (code === 400 && /stage/.test(message)) return 'stage-rejected';
        return 'begin-failed';
    }
    if (code === 403 && [TOOL.put, TOOL.sync, TOOL.invalidation].includes(tool)) return 'site-refused';
    return 'tool-failed';
};

/**
 * `run-YYYYMMDD-HHmmss` stamp in UTC.
 * @param {Date} d
 * @returns {string}
 */
const runStamp = d => d.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');

/**
 * Creates `base`, or `base-2`, `base-3`, … when taken.
 * @param {string} base
 * @param {number} [n]
 * @returns {Promise<string>}
 */
const makeRunDir = (base, n = 1) => {
    const dir = n === 1 ? base : `${base}-${n}`;
    return fs.mkdir(dir).then(
        () => dir,
        e => {
            if (e.code === 'EEXIST') return makeRunDir(base, n + 1);
            throw e;
        },
    );
};

/**
 * Loads a receipt for `--resume`. Only an `unknown` run of the same project, stage and file can be resumed.
 * @param {string} file receipt path
 * @param {{ project: string, stage: string, sha256: string }} want
 * @param {'static'|'site'} [command] names the re-run line: a `site` resume never points at the single-html command
 * @returns {Promise<any>}
 */
const readResume = async (file, want, command = 'static') => {
    const usage = command === 'site' ? `${INVOKE} site <site folder> --project <name>` : `${INVOKE} static <html file> --project <name>`;
    const r = await fs
        .readFile(file, 'utf8')
        .then(JSON.parse)
        .catch(() => {
            throw inputError('bad-input', `cannot read receipt ${file}.\nPass the receipt.json path of the run to resume.`);
        });
    if (r.status !== 'unknown')
        throw inputError('bad-input', `receipt ${file} is ${r.status}; only a run that ended unknown can be resumed.\nRe-run with: ${usage}`);
    if (r.project !== want.project || r.stage !== want.stage || r.file?.sha256 !== want.sha256)
        throw inputError('bad-input', `receipt ${file} is for another project, stage or file.\nRe-run with the same file, --project and --stage as that run.`);
    if (!r.site?.folder)
        throw inputError('bad-input', `receipt ${file} has no shared-site folder; an older self-deploy wrote it.\nRe-run with: ${usage}`);
    return { ...r, finishedAt: null };
};

/** @param {number} ms @returns {Promise<void>} */
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Unsigned GET of a site address (no AWS header). `http` 0 = no answer (timeout, network, TLS, DNS); `body` only for 200.
 * @param {Ctx} ctx
 * @param {string} url
 * @param {number} [reserveMs] kept free of the budget
 * @returns {Promise<{ http: number, body?: Buffer }>}
 */
const fetchSite = (ctx, url, reserveMs = 0) =>
    ctx
        .fetch(url, { signal: AbortSignal.timeout(requestMs(ctx, reserveMs)) })
        .then(async x => (x.status === 200 ? { http: 200, body: Buffer.from(await x.arrayBuffer()) } : { http: x.status }))
        .catch(() => ({ http: 0 }));

/**
 * Stage ①: one HTML file → its folder on the shared site (CDN.md § 5.1 – § 5.5). Writes the receipt before and after every call.
 * With `artifact` it is the front flow (FRONT.md § 7.3): `file` is the site folder (not read), `sync-archive` unzips the
 * artifact into the folder, `put-object` writes its index.html no-store, and the wait checks index.html and every `refs` file.
 * @param {Ctx} ctx
 * @param {{ endpoint: string, account: string, site: { bucket: string, distributionId: string, domain: string }, file: string, project: string,
 *   stage: string, cwd: string, resume?: string, target?: string, replace?: boolean, artifact?: Artifact, build?: { command: string, ms: number },
 *   command?: 'up'|'site', dist?: string }} a `replace` skips the name check (§ 5.3);
 *   `target` is recorded as is (`up` passes its folder or file); without it the receipt records the html file;
 *   `command` and `dist` shape the name-taken `To replace:` line (default `up`)
 * @returns {Promise<{ status: 'completed', url: string, deployId: string, receipt: string }>}
 */
export const staticDeploy = async (ctx, a) => {
    const { artifact } = a;
    const html = artifact ? artifact.index : await fs.readFile(a.file);
    // The receipt's `file` is what `--resume` compares: the html file, or the zip of the site folder.
    const file = artifact ? { bytes: artifact.zip.length, sha256: artifact.sha256 } : { bytes: html.length, sha256: sha256Hex(html) };
    const waitMs = ctx.waitMs ?? DEFAULT_WAIT_MS;
    const pollMs = ctx.pollMs ?? DEFAULT_POLL_MS;
    const resumeFile = a.resume ? path.resolve(a.cwd, a.resume) : undefined;
    const prior = resumeFile ? await readResume(resumeFile, { project: a.project, stage: a.stage, sha256: file.sha256 }, artifact ? 'site' : 'static') : undefined;
    const startedAt = new Date();
    const receiptFile =
        resumeFile ??
        (await fs
            .mkdir(path.join(a.cwd, '.dou-deploy'), { recursive: true })
            .then(() => makeRunDir(path.join(a.cwd, '.dou-deploy', `run-${runStamp(startedAt)}`)))
            .then(dir => path.join(dir, 'receipt.json')));
    const r = prior ?? {
        schemaVersion: 1,
        status: 'unknown',
        startedAt: startedAt.toISOString(),
        finishedAt: null,
        project: a.project,
        stage: a.stage,
        region: ctx.region,
        account: a.account,
        // What was deployed, relative to the cwd, so a later `up` without --project offers this name only for the same target.
        target: a.target ?? targetKey(a.cwd, a.file),
        file,
        ...(artifact && { artifact: { sha256: artifact.sha256, root: artifact.root, files: artifact.files, bytes: artifact.bytes, at: artifact.at } }),
        ...(a.build && { build: { command: a.build.command, ms: a.build.ms } }),
        deployId: null,
        site: null,
        steps: [],
        resources: [],
        url: null,
    };
    /** @returns {Promise<void>} */
    const save = () => fs.writeFile(receiptFile, `${JSON.stringify(r, null, 2)}\n`, { mode: 0o600 });

    /** @param {string} tool @returns {boolean} */
    const isDone = tool => r.steps.some(s => s.tool === tool && s.state === 'done');

    /**
     * Records the step as `sending`, calls the tool (re-sending once on an installer 5xx when `resend`), records the result.
     * An `accepted` answer with `output.resource` leaves the step `waiting` with that resource. A thrown `ExitError(3)` leaves it `sending`.
     * @param {string} tool
     * @param {object} input
     * @param {{ deployId?: string, resend?: boolean }} [o]
     */
    const send = async (tool, input, { deployId, resend } = {}) => {
        const entry = r.steps.find(s => s.tool === tool && s.state !== 'done') ?? r.steps[r.steps.push({ tool }) - 1];
        // `endStatus` records what `end` was sent for, so a resume knows whether to close as aborted or completed.
        Object.assign(entry, {
            state: 'sending',
            ...(tool === TOOL.end ? { endStatus: input.status } : {}),
            http: undefined,
            status: undefined,
            verified: undefined,
            ms: undefined,
        });
        await save();
        const t0 = Date.now();
        const once = () => callTool(ctx, a.endpoint, tool, input, { deployId });
        const first = await once();
        const res = resend && first.status === undefined && first.error.from === 'installer' && first.http >= 500 ? await once() : first;
        const waiting = res.status === 'accepted' && typeof res.output?.resource === 'string';
        Object.assign(entry, {
            state: passed(res) ? 'done' : waiting ? 'waiting' : 'failed',
            http: res.http,
            status: res.status,
            verified: res.verified,
            ms: Date.now() - t0,
            ...(waiting ? { resource: res.output.resource, waitedMs: 0 } : {}),
        });
        await save();
        return res;
    };

    /**
     * Closes the open round as `aborted`, then throws `err`. If closing fails the outcome is unknown (exit 3).
     * @param {string} deployId
     * @param {ExitError} err
     * @returns {Promise<never>}
     */
    const abort = async (deployId, err) => {
        r.reason = err.reason;
        const res = await send(TOOL.end, { deployId, status: 'aborted' }).catch(() => undefined);
        if (!res || !passed(res)) throw unknownOutcome(TOOL.end, 'closing the round as aborted failed');
        throw err;
    };

    /**
     * Name clash (CDN.md § 5.3): a page answers 200 at the folder and no receipt of this work folder uploaded there —
     * same target, project, stage, region, account and site bucket, with `sync-archive` or `put-object` done (whatever the round's final
     * status). 403 or 404 is an empty folder. Any other answer, or none, stops: the check could not run (I1).
     * Runs before `begin`, so nothing was written by the installer.
     * @param {string} url
     * @returns {Promise<void>}
     */
    const checkNameFree = async url => {
        const { http } = await fetchSite(ctx, url);
        if (http === 403 || http === 404) return;
        if (http !== 200)
            throw new ExitError(
                1,
                'static',
                'site-unreachable',
                `site GET: ${url} ${http ? `answered HTTP ${http}` : 'did not answer'}; nothing was uploaded.\n${STOP} the site address could not be checked, so nothing was uploaded.`,
            );
        const mine = (await readReceipts(a.cwd)).some(
            x =>
                x?.project === a.project &&
                x.stage === a.stage &&
                x.region === ctx.region &&
                x.target === r.target &&
                x.account === a.account &&
                x.site?.bucket === a.site.bucket &&
                Array.isArray(x.steps) &&
                x.steps.some(s => [TOOL.put, TOOL.sync].includes(s?.tool) && s.state === 'done'),
        );
        if (mine) return;
        const replaceLine = `${rerunLine(a.command ?? 'up', shellArg(r.target), a.project, { stage: a.stage, region: ctx.region })}${distArg(a.dist)} --replace`;
        throw inputError(
            'name-taken',
            `a page already exists at ${url} under the project name ${a.project}.\nAsk the user: replace that page, or use another project name.\nTo replace: ${replaceLine}`,
        );
    };

    /** @returns {Promise<void>} */
    const deploy = async () => {
        if (!prior) {
            const names = await send(TOOL.names, { project: a.project }).catch(asReadFailure('static', TOOL.names));
            const id = names.output?.deployId;
            if (!passed(names) || typeof id !== 'string' || !DEPLOY_ID_RE.test(id)) throw readFailed('static', TOOL.names, names.http);
            const folder = folderFor(id, a.stage, ctx.region);
            r.site = { bucket: a.site.bucket, distributionId: a.site.distributionId, domain: a.site.domain, folder };
            r.resources.push({ kind: 'site-folder', name: `${a.site.bucket}/${folder}/` });
            await save();
            if (!a.replace) await checkNameFree(siteUrlFor(ctx, r.site, folder));
            const opened = await send(TOOL.begin, { project: a.project, stage: a.stage });
            if (!passed(opened)) throw fail(TOOL.begin, failReason(TOOL.begin, opened));
            if (!opened.output?.deployId) throw unknownOutcome(TOOL.begin, 'begin succeeded without a deployId');
            r.deployId = opened.output.deployId;
            await save();
        }
        if (!r.deployId)
            throw new ExitError(3, 'static', 'unknown-outcome', `${TOOL.begin} got no answer, so the deployId is unknown and the run cannot be resumed.\nDo not re-run now; wait for the round to expire or ask the operator.`);
        const deployId = r.deployId;
        // Resume of an unanswered `end aborted`: only close the round again, never continue it.
        const pendingEnd = r.steps.find(s => s.tool === TOOL.end && s.state !== 'done');
        if (prior && pendingEnd?.endStatus === 'aborted')
            return abort(deployId, fail('resumed run', NEXT[r.reason] ? r.reason : 'tool-failed'));
        const { site } = r;
        const url = siteUrlFor(ctx, site, site.folder);

        // sync-archive and put-object overwrite the same keys: one re-send after an installer 5xx (SPEC § 2.6, FRONT.md § 7.3).
        // Each is skipped when the receipt has it done. `keepExtra`: files of an earlier deploy stay (old hashed assets).
        if (artifact && !isDone(TOOL.sync)) {
            const sync = await send(
                TOOL.sync,
                { bucket: site.bucket, prefix: `${site.folder}/`, archive: { base64: artifact.zip.toString('base64'), sha256: artifact.sha256 }, root: artifact.root, keepExtra: true },
                { deployId, resend: true },
            );
            if (!passed(sync)) await abort(deployId, fail(TOOL.sync, failReason(TOOL.sync, sync)));
        }
        if (!isDone(TOOL.put)) {
            const put = await send(
                TOOL.put,
                {
                    bucket: site.bucket,
                    key: `${site.folder}/${OBJECT_KEY}`,
                    contentType: 'text/html; charset=utf-8',
                    cacheControl: 'no-store',
                    body: { base64: html.toString('base64'), sha256: sha256Hex(html) },
                },
                { deployId, resend: true },
            );
            if (!passed(put)) await abort(deployId, fail(TOOL.put, failReason(TOOL.put, put)));
        }

        // The invalidation is always sent and never waited on: this run waits for the folder address to serve the
        // uploaded bytes (CDN.md § 5.4). The POST is not idempotent: a step the receipt has as accepted (`waiting`) or
        // `done` is never sent again.
        /** @returns {any} the invalidation step once its POST was accepted or succeeded */
        const sentStep = () => r.steps.find(s => s.tool === TOOL.invalidation && (s.state === 'waiting' || s.state === 'done'));
        // Whether an earlier run already sent it decides between invalidation-running (3) and invalidation-timeout (1).
        const resumedWait = !!sentStep();
        if (!resumedWait) {
            const started = await send(TOOL.invalidation, { distributionId: site.distributionId, project: a.project, paths: [`/${site.folder}/*`] }, { deployId });
            if (!sentStep()) await abort(deployId, fail(TOOL.invalidation, failReason(TOOL.invalidation, started)));
        }
        const inv = sentStep();
        // What "serves" means: the html file, or index.html and every file it points at (FRONT.md § 7.3 row 7).
        const expected = [{ url, sha256: sha256Hex(html) }, ...(artifact?.refs ?? []).map(x => ({ url: `${url}${x.path}`, sha256: x.sha256 }))];

        /**
         * End condition: unsigned GETs of the folder address every `pollMs` until the sha256 matches, this run has waited
         * `waitMs`, or only the `end` reserve of the budget is left (I2). Old bytes or a 403 are "not yet". `waitedMs` on
         * the invalidation step is the time until the address served the upload; it adds up across runs and stops there.
         * @returns {Promise<'serves'|'other'|'no-answer'>} `no-answer`: no GET got an HTTP answer
         */
        const waitServed = () => {
            const start = Date.now();
            const base = inv.waitedMs ?? 0;
            // A resume after the address already served (only `end` was lost) checks again without adding to `waitedMs`.
            const served = inv.state === 'done' && Number.isFinite(inv.waitedMs);
            /** @param {boolean} answered @returns {Promise<'serves'|'other'|'no-answer'>} */
            const poll = async answered => {
                if (timeLeft(ctx) <= END_RESERVE_MS) return answered ? 'other' : 'no-answer';
                // One look: every expected address once.
                const got = await Promise.all(expected.map(x => fetchSite(ctx, x.url, END_RESERVE_MS)));
                const elapsed = Date.now() - start;
                const serves = got.every((g, i) => !!g.body && sha256Hex(g.body) === expected[i].sha256);
                Object.assign(inv, served ? {} : { waitedMs: base + elapsed }, serves ? { state: 'done' } : {});
                await save();
                if (serves) return 'serves';
                const seen = answered || got.some(g => g.http > 0);
                if (elapsed >= waitMs) return seen ? 'other' : 'no-answer';
                await sleep(Math.max(0, Math.min(pollMs, waitMs - elapsed, timeLeft(ctx) - END_RESERVE_MS)));
                return poll(seen);
            };
            return poll(false);
        };
        const seen = await waitServed();
        if (seen === 'no-answer')
            throw new ExitError(3, 'static', 'unknown-outcome', `site GET: ${url} gave no answer before the time limit; the outcome is unknown.`);
        if (seen === 'other' && resumedWait) await abort(deployId, fail('site GET', 'invalidation-timeout'));
        if (seen === 'other')
            throw new ExitError(
                3,
                'static',
                'invalidation-running',
                `site GET: ${url} does not serve the new file yet after ${Math.round(inv.waitedMs / 1000)} s of waiting; the file is uploaded and the cache invalidation was sent.`,
            );

        const closed = await send(TOOL.end, { deployId, status: 'completed' });
        if (!passed(closed)) throw unknownOutcome(TOOL.end, 'closing the round as completed did not succeed');
        r.url = url;
    };

    await save();
    try {
        await deploy();
        Object.assign(r, { status: 'completed', finishedAt: new Date().toISOString() });
        await save();
        return { status: 'completed', url: r.url, deployId: r.deployId, receipt: path.relative(a.cwd, receiptFile) };
    } catch (caught) {
        // The front flow's failure lines name the `site` stage (① keeps `static`).
        const e = artifact && caught instanceof ExitError && caught.stage === 'static' ? new ExitError(caught.code, 'site', caught.reason, caught.message) : caught;
        // Exit 1 closed the round; exit 2 (name-taken) stopped before `begin`. Both leave nothing open.
        Object.assign(r, { status: e instanceof ExitError && e.code !== 3 ? 'aborted' : 'unknown', finishedAt: new Date().toISOString() });
        await save();
        if (!(e instanceof ExitError && e.code === 3 && r.deployId)) throw e;
        // A known round can be resumed: print the one command that does it (fix round 1, A2). The front flow resumes
        // with `site <site folder>`, which packs the same folder again and never builds.
        const resumeLine = [
            `${INVOKE} ${artifact ? 'site' : 'static'} ${shellArg(path.resolve(a.cwd, a.file))}`,
            `--project ${a.project} --stage ${a.stage}`,
            ...(ctx.region === DEFAULT_REGION ? [] : [`--region ${ctx.region}`]),
            `--resume ${shellArg(receiptFile)}`,
        ].join(' ');
        throw new ExitError(3, e.stage, e.reason, `${e.message.split('\n')[0]}\nDo not re-run this command. Resume the same round once with:\n${resumeLine}`);
    }
};

// ---------------------------------------------------------------- doctor · find · check · up

const MIN_NODE = 24;
const INSTALLER_NAME_RE = /^(dev|prod)-eureka-deploy-api$/;
// Stage ① uploads into a folder of the shared site (CDN.md § 5.2); `presign-put` is for stages ② · ③.
const STAGE1_TOOLS = [TOOL.names, TOOL.begin, TOOL.end, TOOL.put, TOOL.invalidation];

/**
 * Signed request for a read call. Never throws: no answer (timeout, network) is `http: 0`.
 * @param {Ctx} ctx
 * @param {{ method: string, url: string, service: string, region?: string, headers?: Record<string,string>, body?: string }} q
 *   `region` defaults to `ctx.region`; a global service passes its own
 * @returns {Promise<{ http: number, text: string }>}
 */
const signedRead = (ctx, { method, url, service, region = ctx.region, headers = {}, body }) => {
    // `host` is signed but set by fetch itself.
    const { host, ...signed } = signRequest({ method, url, headers, body, service, region, credentials: ctx.credentials });
    return ctx
        .fetch(url, { method, headers: signed, body, signal: AbortSignal.timeout(requestMs(ctx)) })
        .then(async r => ({ http: r.status, text: await r.text() }))
        .catch(() => ({ http: 0, text: '' }));
};

/**
 * @param {string} text
 * @returns {any} parsed JSON or undefined
 */
const parseJson = text => {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
};

/**
 * Account of the signed-in keys: signed STS `GetCallerIdentity` (SPEC § 2.4 step 1). A 403 is `credentials-rejected`
 * for env keys and `login-required` for the profile; any other failure is `tool-failed`.
 * @param {Ctx} ctx
 * @param {string} [stage] stage named in the failure line
 * @returns {Promise<{ account: string }>}
 */
export const whoami = async (ctx, stage = 'doctor') => {
    const res = await signedRead(ctx, {
        method: 'POST',
        url: hostFor(ctx, 'sts'),
        service: 'sts',
        headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
        body: 'Action=GetCallerIdentity&Version=2011-06-15',
    });
    if (res.http === 403 && ctx.credentials.source === 'profile')
        throw new ExitError(1, stage, 'login-required', `STS rejected the login of profile ${PROFILE}.\n${LOGIN_LINE}`);
    if (res.http === 403)
        throw new ExitError(1, stage, 'credentials-rejected', `STS rejected the AWS keys from the environment.\n${STOP} the AWS keys given to this machine were rejected; whoever issued them must give valid ones.`);
    const account = /<Account>(\d{12})<\/Account>/.exec(res.text)?.[1];
    if (res.http !== 200 || !account) throw readFailed(stage, 'STS GetCallerIdentity', res.http);
    return { account };
};

/**
 * Node floor and a signed STS check (SPEC § 2.1). `makeContext` read the credentials; for the profile it also found a new enough AWS CLI.
 * @param {Ctx} ctx `ctx.minNode` overrides the Node floor (tests and lab only)
 * @returns {Promise<{ account: string }>}
 */
const doctor = async ctx => {
    const floor = ctx.minNode ?? MIN_NODE;
    if (Number(process.versions.node.split('.')[0]) < floor)
        throw new ExitError(
            1,
            'doctor',
            'tool-missing',
            `Node ${process.versions.node} at ${process.execPath} is older than ${floor}.\n${STOP} Node ${floor} or later is needed. With Homebrew: brew install node. Otherwise: https://nodejs.org/en/download`,
        );
    return whoami(ctx, 'doctor');
};

// ---------------------------------------------------------------- shared site (CDN.md § 5.2)

// CloudFront is a global service: its API is signed for us-east-1 whatever `--region` says.
const CLOUDFRONT_REGION = 'us-east-1';
const SITE_BUCKET_RE = /^(.+-sites)\.s3\.([a-z0-9-]+\.)?amazonaws\.com$/;
const MANAGED_TAG_RE = /<Tag>\s*<Key>deploy-managed<\/Key>\s*<Value>true<\/Value>\s*<\/Tag>/;

/**
 * First `<tag>` value in an XML fragment.
 * @param {string} xml
 * @param {string} tag
 * @returns {string|undefined}
 */
const xmlValue = (xml, tag) => new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1];

/**
 * One `<DistributionSummary>` block. Its `<Id>` and `<DomainName>` also appear inside `<Origins>`, so the
 * distribution's values are read with that block cut out and the bucket from inside it (carry 4).
 * @param {string} block
 * @returns {{ id?: string, arn?: string, domain?: string, bucket?: string }}
 */
const parseSummary = block => {
    const origins = /<Origins>[\s\S]*<\/Origins>/.exec(block)?.[0] ?? '';
    const own = block.replace(origins, '');
    const bucket = [...origins.matchAll(/<DomainName>([^<]*)<\/DomainName>/g)].map(m => SITE_BUCKET_RE.exec(m[1])?.[1]).find(Boolean);
    return { id: xmlValue(own, 'Id'), arn: xmlValue(own, 'ARN'), domain: xmlValue(own, 'CNAME') ?? xmlValue(own, 'DomainName'), bucket };
};

/**
 * Signed `GET` to the CloudFront API; a failed answer is a read failure in `find`, never re-sent.
 * @param {Ctx} ctx
 * @param {string} pathAndQuery after the API base, e.g. `/2020-05-31/distribution`
 * @param {string} what the call, named in the failure line
 * @param {RegExp} expect what a usable body holds
 * @returns {Promise<string>} the XML body
 */
const cloudfrontRead = async (ctx, pathAndQuery, what, expect) => {
    const res = await signedRead(ctx, { method: 'GET', url: `${hostFor(ctx, 'cloudfront')}${pathAndQuery}`, service: 'cloudfront', region: CLOUDFRONT_REGION });
    if (res.http !== 200 || !expect.test(res.text)) throw readFailed('find', what, res.http);
    return res.text;
};

/** @returns {ExitError} `find no-site`: the account has no shared site (CDN.md § 5.2) */
const noSite = () =>
    new ExitError(
        1,
        'find',
        'no-site',
        `this AWS account has no shared site (a CloudFront distribution in front of a *-sites bucket, tagged deploy-managed=true).\n${STOP} this AWS account has no shared site to deploy to; the operator must set one up.`,
    );

/**
 * Every distribution summary, following `NextMarker` while `IsTruncated` is true. A truncated page without a
 * `NextMarker`, or with one already sent in this walk, is a `find` read failure: no partial list, no endless loop.
 * @param {Ctx} ctx
 * @param {string} [marker]
 * @param {string[]} [sent] markers already sent in this walk
 * @returns {Promise<{ id?: string, arn?: string, domain?: string, bucket?: string }[]>}
 */
const listDistributions = async (ctx, marker = '', sent = []) => {
    const xml = await cloudfrontRead(
        ctx,
        `/2020-05-31/distribution${marker ? `?Marker=${encodeURIComponent(marker)}` : ''}`,
        'CloudFront ListDistributions',
        /<DistributionList[\s>]/,
    );
    const page = [...xml.matchAll(/<DistributionSummary>([\s\S]*?)<\/DistributionSummary>/g)].map(m => parseSummary(m[1]));
    if (!/<IsTruncated>true<\/IsTruncated>/.test(xml)) return page;
    const next = xmlValue(xml, 'NextMarker');
    const walked = [...sent, marker];
    if (!next || walked.includes(next)) throw readFailed('find', 'CloudFront ListDistributions', 200);
    return [...page, ...(await listDistributions(ctx, next, walked))];
};

/**
 * The workspace's shared site: the one distribution whose S3 origin bucket ends with `-sites` and that carries
 * `deploy-managed=true`. Tags are asked only for `-sites` candidates. `domain` is the first alias, else `DomainName`.
 * Ends 1 `find no-site` or `find many-sites` otherwise.
 * @param {Ctx} ctx
 * @returns {Promise<{ bucket: string, distributionId: string, domain: string }>}
 */
export const findSite = async ctx => {
    const candidates = (await listDistributions(ctx)).filter(d => d.bucket && d.id);
    const tagged = await Promise.all(
        candidates.map(d =>
            cloudfrontRead(ctx, `/2020-05-31/tagging?Resource=${encodeURIComponent(d.arn ?? '')}`, 'CloudFront ListTagsForResource', /<Tags[\s>]/).then(xml =>
                MANAGED_TAG_RE.test(xml),
            ),
        ),
    );
    const sites = candidates.filter((_, i) => tagged[i]);
    if (!sites.length) throw noSite();
    if (sites.length > 1) {
        const named = sites.map(d => `${d.domain} (${d.id})`).join(', ');
        throw new ExitError(1, 'find', 'many-sites', `found ${sites.length} shared sites: ${named}.\n${STOP} found more than one shared site (${named}); the operator must say which one to use.`);
    }
    const [d] = sites;
    return { bucket: d.bucket, distributionId: d.id, domain: d.domain };
};

/**
 * Finds the one `<stage>-eureka-deploy-api` in the account and writes `<ctx.home>/config.json` (0600) (SPEC § 2.4).
 * Then finds the shared site (`findSite`) and saves it as `site`.
 * Ends 1 without touching config.json on another account, no installer or more than one, no shared site or more than one.
 * @param {Ctx} ctx
 * @param {{ stage?: string }} opts `stage` keeps only the installer of that stage
 * @returns {Promise<{ endpoint: string, account: string, apiName: string, site: { bucket: string, distributionId: string, domain: string } }>}
 */
export const findInstaller = async (ctx, { stage } = {}) => {
    const { account } = await whoami(ctx, 'find');
    const file = path.join(ctx.home, 'config.json');
    const saved = parseJson(await fs.readFile(file, 'utf8').catch(() => ''));
    if (saved?.account && saved.account !== account)
        throw new ExitError(1, 'find', 'account-mismatch', `signed in to account ${account}, but config.json is for account ${saved.account}.\n${STOP} the signed-in AWS account is not the one this machine was set up for.`);
    const res = await signedRead(ctx, { method: 'GET', url: `${hostFor(ctx, 'apigateway')}/restapis?limit=500`, service: 'apigateway' });
    const list = parseJson(res.text);
    if (res.http !== 200 || !list) throw readFailed('find', 'GET /restapis', res.http);
    // `item`, or `_embedded.item` that is an object when there is one api (SPEC § 2.4 step 3).
    const apis = [list.item ?? list._embedded?.item ?? []].flat();
    const found = apis.filter(x => INSTALLER_NAME_RE.test(x?.name ?? '') && (!stage || x.name.startsWith(`${stage}-`)));
    if (!found.length) throw new ExitError(1, 'find', 'no-installer', `this AWS account has no deploy installer (<stage>-eureka-deploy-api).\n${STOP} this AWS account has no deploy installer; the operator must install one.`);
    if (found.length > 1)
        throw new ExitError(1, 'find', 'many-installers', `found ${found.length} installers: ${found.map(x => x.name).join(', ')}.\n${STOP} the operator must say which installer to use.`);
    const [api] = found;
    const endpoint = endpointFor(ctx, api.id, api.name.split('-')[0]);
    const site = await findSite(ctx);
    const config = {
        schemaVersion: 1,
        credentials: ctx.credentials.source,
        ...(ctx.credentials.source === 'profile' ? { profile: PROFILE } : {}),
        account,
        region: ctx.region,
        endpoint,
        site,
        foundAt: new Date().toISOString(),
    };
    await fs.mkdir(ctx.home, { recursive: true });
    await fs.writeFile(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    await fs.chmod(file, 0o600); // `mode` applies only when the file is created
    return { endpoint, account, apiName: api.name, site };
};

/**
 * Checks the installer's tool list, then calls the read-only `resolve-names` (SPEC § 2.5).
 * Returns the missing stage ① tools (plus `sync-archive` with `front`) without calling `resolve-names` when any is missing.
 * @param {Ctx} ctx
 * @param {string} endpoint
 * @param {string} project
 * @param {{ front?: boolean }} [opts] `front`: a front-end site is deployed, so `sync-archive` is required too
 * @returns {Promise<{ missing: string[] }>}
 */
export const checkInstaller = async (ctx, endpoint, project, { front = false } = {}) => {
    const res = await signedRead(ctx, { method: 'GET', url: `${endpoint}/tools`, service: 'execute-api' });
    const list = parseJson(res.text)?.list;
    if (res.http !== 200 || !Array.isArray(list)) throw readFailed('check', 'GET /tools', res.http);
    const have = list.map(x => `${x.tool}@${x.version}`);
    const missing = (front ? [...STAGE1_TOOLS, TOOL.sync] : STAGE1_TOOLS).filter(x => !have.includes(x));
    if (missing.length) return { missing };
    const names = await callTool(ctx, endpoint, TOOL.names, { project }).catch(asReadFailure('check', TOOL.names));
    if (!passed(names) || !names.output?.short) throw readFailed('check', TOOL.names, names.http);
    return { missing, deployId: typeof names.output.deployId === 'string' ? names.output.deployId : undefined };
};

/**
 * @param {string[]} missing
 * @returns {ExitError}
 */
const toolsMissing = missing =>
    new ExitError(1, 'check', 'installer-tool-missing', `the installer lacks: ${missing.join(', ')}.\n${STOP} the deploy installer is missing tools; the operator must update it.`);

/**
 * The html file to deploy: `target` itself when it is a file, else the one `.html` at the top of the folder.
 * @param {string} target
 * @param {{ project?: string, stage?: string, region?: string }} [a] kept in the `many-html` re-run line
 * @returns {string}
 */
export const pickHtml = (target, a = {}) => {
    const usage = `${INVOKE} up <folder, html file or zip> --project <name>`;
    if (!target) throw inputError('bad-input', `a folder, html file or zip is required.\nRe-run with: ${usage}`);
    const stat = (() => {
        try {
            return statSync(target);
        } catch {
            throw inputError('bad-input', `not found: ${target}.\nCheck the path and re-run.`);
        }
    })();
    if (stat.isFile()) return target;
    if (!stat.isDirectory()) throw inputError('bad-input', `${target} is neither a file nor a folder.\nRe-run with: ${usage}`);
    const html = readdirSync(target, { withFileTypes: true })
        .filter(d => d.isFile() && d.name.endsWith('.html'))
        .map(d => d.name)
        .sort();
    if (!html.length) throw inputError('no-html', `no .html file at the top of ${target}.\n${STOP} there is no html file at the top of that folder to deploy.`);
    if (html.length > 1)
        throw inputError('many-html', `found ${html.length} html files in ${target}: ${html.join(', ')}.\nPick one and re-run with: ${rerunLine('up', '<html file>', a.project ?? '<name>', a)}`);
    return path.join(target, html[0]);
};

// ---------------------------------------------------------------- target finding (SPEC § 3.6 대상 찾기)

const FIND_DEPTH = 4;
const FIND_SHOW = 5;

/** @typedef {{ dir: string, kind: 'front'|'site'|'html', changed?: boolean }} Candidate */

/**
 * What `dir` would deploy as, or undefined: a front project, a built-only site folder, or a folder with a top-level .html.
 * @param {string} dir
 * @returns {Promise<Candidate['kind']|undefined>}
 */
const candidateKind = async dir => {
    if (await isFrontProject(dir)) return 'front';
    if (SITE_DIRS.some(n => lstatSync(path.join(dir, n, 'index.html'), { throwIfNoEntry: false })?.isFile())) return 'site';
    const top = (() => {
        try {
            return readdirSync(dir, { withFileTypes: true });
        } catch {
            return [];
        }
    })();
    return top.some(d => d.isFile() && d.name.endsWith('.html')) ? 'html' : undefined;
};

/**
 * Deployable folders under `root`, at most FIND_DEPTH deep. Skips dot folders, node_modules and symlinks; never looks inside a candidate.
 * @param {string} root
 * @returns {Promise<Candidate[]>}
 */
export const findCandidates = async root => {
    /** @param {string} dir @param {number} depth @returns {Promise<Candidate[]>} */
    const walk = async (dir, depth) => {
        const kind = depth > 0 ? await candidateKind(dir) : undefined;
        if (kind) return [{ dir, kind }];
        if (depth >= FIND_DEPTH) return [];
        const subs = (() => {
            try {
                return readdirSync(dir, { withFileTypes: true });
            } catch {
                return [];
            }
        })().filter(d => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules');
        const found = await Promise.all(subs.sort((x, y) => x.name.localeCompare(y.name)).map(d => walk(path.join(dir, d.name), depth + 1)));
        return found.flat();
    };
    return walk(root, 0);
};

/**
 * Untracked or modified files under `root` relative to it, or undefined outside a git work tree (or without git).
 * @param {string} root
 * @returns {Promise<string[]|undefined>}
 */
const changedFiles = root =>
    run('git', ['-C', root, 'ls-files', '--modified', '--others', '--exclude-standard'], { timeout: 10000, maxBuffer: 8 * 1024 * 1024 }).then(
        r => r.stdout.split('\n').filter(Boolean),
        () => undefined,
    );

/**
 * The folder to deploy when `target` has no top-level .html and is not a front project (SPEC § 3.6 대상 찾기).
 * One changed candidate, or else exactly one candidate: `found-folder`. Several: `many-folders`. None: `no-html`. Always throws ExitError(2).
 * @param {string} target a folder
 * @param {{ project?: string, stage?: string, region?: string }} a kept in the re-run line
 * @returns {Promise<never>}
 */
const findTarget = async (target, a) => {
    const root = path.resolve(target);
    const changed = await changedFiles(root);
    const all = (await findCandidates(root)).map(c => {
        const rel = path.relative(root, c.dir);
        return { ...c, rel: path.join(target, rel), changed: changed?.some(f => f.startsWith(`${rel}/`)) ?? false };
    });
    const fresh = all.filter(c => c.changed);
    const pick = fresh.length === 1 ? fresh[0] : fresh.length === 0 && all.length === 1 ? all[0] : undefined;
    const { stage = 'prod', region = DEFAULT_REGION } = a;
    /** @param {string} t @returns {string} the up line for `t`, with `--project` only when the user gave one */
    const line = t =>
        [
            `${INVOKE} up ${t}`,
            ...(a.project ? [`--project ${a.project}`] : []),
            ...(stage === 'prod' ? [] : [`--stage ${stage}`]),
            ...(region === DEFAULT_REGION ? [] : [`--region ${region}`]),
        ].join(' ');
    if (pick)
        throw inputError('found-folder', `no .html file at the top of ${target}; the folder to deploy is ${pick.rel} (${pick.kind}${pick.changed ? ', new or changed' : ''}).\nRe-run with: ${line(shellArg(pick.rel))}`);
    if (all.length) {
        const shown = [...fresh, ...all.filter(c => !c.changed)].slice(0, FIND_SHOW).map(c => `  ${c.rel} (${c.kind}${c.changed ? ', new or changed' : ''})`);
        throw inputError('many-folders', `no .html file at the top of ${target}; ${all.length} folders could be deployed:\n${shown.join('\n')}\nAsk the user which one, then re-run with: ${line('<folder>')}`);
    }
    throw inputError('no-html', `no .html file at the top of ${target}, and no folder below it to deploy.\n${STOP} there is no html file or front-end project in that folder to deploy.`);
};

/**
 * A full re-run line: `node <script> <command> <target> --project <name>`, with `--stage` / `--region` when not the default.
 * @param {string} command
 * @param {string} target as printed: a path through `shellArg`, or a `<…>` placeholder
 * @param {string} project
 * @param {{ stage?: string, region?: string }} a
 * @returns {string}
 */
const rerunLine = (command, target, project, { stage = 'prod', region = DEFAULT_REGION }) =>
    [
        `${INVOKE} ${command} ${target} --project ${project}`,
        ...(stage === 'prod' ? [] : [`--stage ${stage}`]),
        ...(region === DEFAULT_REGION ? [] : [`--region ${region}`]),
    ].join(' ');

/**
 * The ` --dist <folder>` a front re-run line keeps, or '' without `--dist`.
 * @param {string} [dist]
 * @returns {string}
 */
const distArg = dist => (dist === undefined ? '' : ` --dist ${shellArg(dist)}`);

/**
 * A deploy target (folder or file) as a path relative to `cwd`: `.`, `siteA`, `siteA/page.html`. Receipts live under
 * `<cwd>/.dou-deploy/`, so the key must survive moving the folder or mounting it elsewhere (`/work` in the lab).
 * Both sides are real paths first, so a symlinked temp folder still compares equal.
 * @param {string} cwd
 * @param {string} target
 * @returns {string}
 */
const targetKey = (cwd, target) => {
    /** @param {string} p @returns {string} */
    const real = p => {
        try {
            return realpathSync(p);
        } catch {
            return path.resolve(p);
        }
    };
    const base = real(cwd);
    return path.relative(base, real(path.resolve(base, target))) || '.';
};

/**
 * The `receipt.json` of every `<cwd>/.dou-deploy/run-<stamp>` folder, newest first; one that does not parse is undefined.
 * @param {string} cwd
 * @returns {Promise<any[]>}
 */
const readReceipts = async cwd => {
    const dir = path.join(cwd, '.dou-deploy');
    const runs = (await fs.readdir(dir).catch(() => [])).filter(n => n.startsWith('run-')).sort().reverse();
    return Promise.all(
        runs.map(n =>
            fs
                .readFile(path.join(dir, n, 'receipt.json'), 'utf8')
                .then(JSON.parse)
                .catch(() => undefined),
        ),
    );
};

/**
 * Project and stage of the newest receipt under `<cwd>/.dou-deploy/run-*` that parses, holds a valid name and
 * records the same `target` (C2, follow-up 1). A receipt without `target` or with another one is ignored.
 * ponytail: newest = last folder name in sort order (`run-<UTC stamp>[-n]`); within one second `-10` sorts before `-2`.
 * @param {string} cwd
 * @param {string} target the current target as `targetKey` gives it
 * @returns {Promise<{ project: string, stage?: string }|undefined>}
 */
const earlierDeploy = async (cwd, target) => {
    const receipts = await readReceipts(cwd);
    /** @param {any} r @returns {boolean} */
    const usable = r => {
        try {
            return r?.target === target && typeof r.project === 'string' && projectName(r.project, { api: false }) === r.project;
        } catch {
            return false;
        }
    };
    const r = receipts.find(usable);
    return r && { project: r.project, stage: STAGES.includes(r.stage) ? r.stage : undefined };
};

/**
 * The front-end flow of `up`, decided from the target alone (FRONT.md § 7.1): a folder that is a front-end project
 * (built), or any folder with `--dist` (built only when it is a front-end project). A file with `--dist` ends 2.
 * @param {{ target?: string, dist?: string }} a
 * @returns {Promise<{ dir: string, build: boolean }|undefined>} undefined: the single-html flow
 */
const frontOf = async ({ target, dist }) => {
    const stat = target ? await fs.stat(target).catch(() => undefined) : undefined;
    if (!stat?.isDirectory()) {
        if (stat && dist !== undefined) throw inputError('bad-input', `${target} is a file; --dist names a folder inside a project folder.\nRe-run with: ${INVOKE} up <project folder> --dist <folder> --project <name>`);
        return undefined;
    }
    const dir = path.resolve(target);
    const build = await isFrontProject(dir);
    // A folder with no html at its top but a built site folder (dist · build · out): deploy that site, no build.
    const builtOnly = () =>
        !readdirSync(dir, { withFileTypes: true }).some(d => d.isFile() && d.name.endsWith('.html')) &&
        SITE_DIRS.some(n => lstatSync(path.join(dir, n, 'index.html'), { throwIfNoEntry: false })?.isFile());
    return build || dist !== undefined || builtOnly() ? { dir, build } : undefined;
};

/**
 * `up` input (SPEC § 3.6): the html file or the front-end project, a project name, then the `static` rules; a front
 * folder that will not be built also has its site folder checked (`findSiteDir`). Throws `ExitError(2)`, never calls AWS and never builds.
 * Without `--project` the message names the project of the earlier deploy of the same target when there is one, else a suggestion.
 * @param {{ target?: string, project?: string, stage?: string, stageGiven?: boolean, region?: string, cwd: string, dist?: string }} a
 * @returns {Promise<{ file?: string, front?: { dir: string, build: boolean } }>} the html file, or the front-end project folder
 */
const upInput = async a => {
    const { target, project } = a;
    const front = await frontOf(a);
    const file = front ? undefined : await Promise.resolve()
        .then(() => pickHtml(target, a))
        .catch(e => (e instanceof ExitError && e.reason === 'no-html' ? findTarget(target, a) : Promise.reject(e)));
    if (!project) {
        const prior = await earlierDeploy(a.cwd, targetKey(a.cwd, target));
        // The earlier stage keeps the same address unless the user named a stage (follow-up 2).
        const stage = a.stageGiven || !prior?.stage ? a.stage : prior.stage;
        const dist = distArg(a.dist);
        if (prior)
            throw inputError('project-required', `project name is required; the earlier deploy of this folder used: ${prior.project}.\nRe-run with: ${rerunLine('up', shellArg(target), prior.project, { ...a, stage })}${dist}`);
        // Suggestion per SPEC § 4.1 without the `-api` step: the folder's name, or the file's folder's name.
        const folder = path.basename(file === target ? path.dirname(path.resolve(file)) : path.resolve(target));
        const name = (() => {
            try {
                return projectName(folder, { api: false });
            } catch {
                return '<name>';
            }
        })();
        throw inputError('project-required', `project name is required; suggested: ${name}.\nRe-run with: ${rerunLine('up', shellArg(target), name, a)}${dist}`);
    }
    if (front) {
        checkProjectName(a, 'up', target, a.dist);
        if (front.build && (await nextExportOff(front.dir)))
            throw inputError(
                'static-export-off',
                `${target} is a Next.js project, and next.config does not set output: 'export', so its build makes no static site.\n` +
                    `Set output: 'export' in next.config (and images: { unoptimized: true } if the app uses next/image). An app that needs API routes, server actions or server rendering cannot be deployed as a static site; tell the user so instead.\n` +
                    `Re-run with: ${rerunLine('up', shellArg(target), project, a)}${distArg(a.dist)}`,
            );
        // No build will run: the site folder is already there to check, before any AWS call (SPEC § 3.6).
        if (!front.build) findSiteDir(front.dir, a.dist);
        return { front };
    }
    await checkStaticInput({ ...a, target: file }, 'up', target);
    return { file };
};

/**
 * Exit 3 for an error that is not a planned stop. The error itself is not shown: it may hold a response body.
 * @param {string} stage
 * @returns {ExitError}
 */
const unexpected = stage =>
    new ExitError(3, stage, 'unknown-outcome', 'unexpected error; the outcome is unknown.\nRead the receipt under .dou-deploy/ before re-running.');

/**
 * `doctor` → `find` → `check` → `static` in one go (SPEC § 3.6). The first stage that fails ends it; no receipt before `static`.
 * A front-end project goes `doctor` → `find` → `check` → build → pack → `site` (FRONT.md § 7.1); the upload budget starts
 * again when the build ends.
 * @param {Ctx} ctx
 * @param {{ target: string, project?: string, stage: string, cwd: string, resume?: string, replace?: boolean, dist?: string,
 *   env?: NodeJS.ProcessEnv }} a `resume` and `replace` as in `static`; `env` is the build's environment (without `AWS_*`)
 * @returns {Promise<{ status: 'completed', url: string, deployId: string, receipt: string }>}
 */
export const up = async (ctx, a) => {
    const { file, front } = await upInput({ ...a, region: ctx.region });
    /** @template T @param {string} stage @param {() => Promise<T>} fn @returns {Promise<T>} */
    const step = (stage, fn) =>
        fn().catch(e => {
            throw e instanceof ExitError ? e : unexpected(stage);
        });
    await step('doctor', () => doctor(ctx));
    const found = await step('find', () => findInstaller(ctx));
    const { missing, deployId } = await step('check', () => checkInstaller(ctx, found.endpoint, a.project, { front: !!front }));
    if (missing.length) throw toolsMissing(missing);
    const deploy = { endpoint: found.endpoint, account: found.account, site: found.site, project: a.project, stage: a.stage, cwd: a.cwd, resume: a.resume, replace: a.replace, target: targetKey(a.cwd, a.target) };
    if (!front) return step('static', () => staticDeploy(ctx, { ...deploy, file }));
    const env = a.env ?? process.env;
    const build = front.build
        ? await step('build', () => buildProject(front.dir, { env, limitMs: (env.SELF_DEPLOY_FAKE && Number(env.SELF_DEPLOY_BUILD_MS)) || DEFAULT_BUILD_MS }))
        : undefined;
    const siteDir = findSiteDir(front.dir, a.dist);
    const rerun = `${rerunLine('up', shellArg(a.target), a.project, a)}${distArg(a.dist)}${a.replace ? ' --replace' : ''}`;
    // The site folder's path (`/<deployId>/<stage>/<region>/`): named in absolute-paths, stripped from HTML links (SPEC § 11 경로 기준).
    const base = deployId && found.site?.domain ? new URL(siteUrlFor(ctx, found.site, folderFor(deployId, a.stage, ctx.region))).pathname : undefined;
    const artifact = await step('site', () => packSite(siteDir, { rerun, base }));
    // The build has its own limit; the upload gets the whole budget from here (FRONT.md, PLAN-3 task 3).
    const uploadCtx = build && ctx.budgetMs ? { ...ctx, deadline: Date.now() + ctx.budgetMs } : ctx;
    return step('site', () => staticDeploy(uploadCtx, { ...deploy, file: siteDir, artifact, build, dist: a.dist }));
};

// ---------------------------------------------------------------- front: build and pack (FRONT.md)

const MAX_SITE_FILES = 500;
const MAX_SITE_BYTES = 128_000_000;
const MAX_ZIP_BYTES = 4_000_000;
const SITE_DIRS = ['dist', 'build', 'out'];
const DEFAULT_BUILD_MS = 600_000;

/**
 * Deflated zip of `entries`, sorted by name, UTF-8 names, fixed time (1980-01-01 00:00): same entries, same bytes.
 * Header layout the real installer's adm-zip accepted (task 0): version 20, flag 0x0800, CRC and sizes in the local header.
 * ponytail: no zip64; the limits (500 files, 128 MB) stay far below its 65,535-entry and 4 GB ceilings.
 * @param {{ name: string, bytes: Buffer }[]} entries
 * @returns {Buffer}
 */
export const zipOf = entries => {
    const packed = [...entries]
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map(e => ({ name: Buffer.from(e.name, 'utf8'), data: deflateRawSync(e.bytes), crc: crc32(e.bytes), size: e.bytes.length }));
    /** Fields shared by the local and central headers, from "version needed" to "name length". */
    const common = p => {
        const b = Buffer.alloc(24);
        b.writeUInt16LE(20, 0);
        b.writeUInt16LE(0x0800, 2);
        b.writeUInt16LE(8, 4);
        b.writeUInt16LE(0, 6);
        b.writeUInt16LE(0x21, 8);
        b.writeUInt32LE(p.crc, 10);
        b.writeUInt32LE(p.data.length, 14);
        b.writeUInt32LE(p.size, 18);
        b.writeUInt16LE(p.name.length, 22);
        return b;
    };
    /** @param {number} n @returns {Buffer} */
    const u32 = n => {
        const b = Buffer.alloc(4);
        b.writeUInt32LE(n);
        return b;
    };
    const locals = packed.map(p => Buffer.concat([u32(0x04034b50), common(p), Buffer.alloc(2), p.name, p.data]));
    const offsets = locals.reduce((acc, l) => [...acc, acc.at(-1) + l.length], [0]);
    const central = Buffer.concat(
        packed.map((p, i) => {
            // made-by, common fields, then extra · comment · disk · internal · external lengths (zero) and the local offset.
            const tail = Buffer.alloc(16);
            tail.writeUInt32LE(offsets[i], 12);
            return Buffer.concat([u32(0x02014b50), Buffer.from([20, 0]), common(p), tail, p.name]);
        }),
    );
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(packed.length, 8);
    end.writeUInt16LE(packed.length, 10);
    end.writeUInt32LE(central.length, 12);
    end.writeUInt32LE(offsets.at(-1), 16);
    return Buffer.concat([...locals, central, end]);
};

/** `src` / `href` attribute values in double or single quotes. ponytail: no CSS `url()`, no JS strings. */
const ATTR_RE = /(?<![\w-])(src|href)(\s*=\s*)(["'])(.*?)\3/gi;

/**
 * `html` with the text inside `<script>` and `<style>` elements removed (their opening tags kept): links only, no inline code.
 * @param {string} html
 * @returns {string}
 */
const linkText = html => html.replace(/(<(script|style)\b[^>]*>)[\s\S]*?<\/\2\s*>/gi, '$1');

/**
 * Every `src` / `href` value that starts with one `/` made relative to the page: `"/x"` → `"./x"` at the top of the
 * site, `"../x"` one folder down. The site is served under its project folder, so `/x` would reach the top of the
 * shared domain instead (FRONT.md F5; `/assets/` is the case the installer's `embedEnv` already covered).
 * ponytail: html attributes only; absolute paths inside JS bundles or CSS `url()` are not rewritten.
 * @param {string} html
 * @param {number} [depth] folders between the site top and the page
 * @param {string} [base] the site folder's path (`/<deployId>/<stage>/<region>/`); a link under it loses that part first
 * @returns {{ html: string }}
 */
export const rewriteIndex = (html, depth = 0, base) => {
    const up = depth ? '../'.repeat(depth) : './';
    /** @param {string} value @returns {string} the path after the site folder, or after the leading `/` */
    const rel = value => (base && value.startsWith(base) ? value.slice(base.length) : value.slice(1));
    return { html: html.replace(ATTR_RE, (m, attr, eq, q, value) => (value.startsWith('/') && !value.startsWith('//') ? `${attr}${eq}${q}${up}${rel(value)}${q}` : m)) };
};

/**
 * The built site folder: `dist` when given (relative to `dir`), else the one of dist · build · out with an index.html.
 * More than one of them ends 2 `no-site-folder`: nothing tells which one the build just wrote (a stale one may be there).
 * A `dist` whose real path is outside `dir` ends 2 `bad-input`: the folder is served publicly, and `../` or a symlink
 * could otherwise publish any folder on the machine.
 * @param {string} dir project folder
 * @param {string} [dist] `--dist`
 * @returns {string}
 */
export const findSiteDir = (dir, dist) => {
    /** @param {string} d @returns {boolean} a regular-file index.html (a symlink does not count) */
    const hasIndex = d => {
        try {
            return lstatSync(path.join(d, 'index.html')).isFile();
        } catch {
            return false;
        }
    };
    /** @param {string} d @returns {boolean} the real path of d is dir itself or under it; unresolvable counts as outside */
    const isInside = d => {
        try {
            const root = realpathSync(dir);
            const real = realpathSync(d);
            return real === root || real.startsWith(root + path.sep);
        } catch {
            return false;
        }
    };
    if (dist && hasIndex(path.resolve(dir, dist)) && !isInside(path.resolve(dir, dist)))
        throw inputError(
            'bad-input',
            `--dist ${dist} is outside the project folder ${dir}.\n${STOP} --dist must name a folder inside the project folder (${dir}), so nothing was deployed.`,
        );
    const matched = dist ? [] : SITE_DIRS.filter(n => hasIndex(path.join(dir, n)));
    if (matched.length > 1)
        throw inputError(
            'no-site-folder',
            `${dir} has more than one built site folder: ${matched.join(', ')}.\n${STOP} more than one built site folder was found (${matched.join(', ')} in ${dir}), so nothing was deployed; --dist picks the one to deploy.`,
        );
    const found = dist ? [path.resolve(dir, dist)].find(hasIndex) : matched[0] && path.join(dir, matched[0]);
    if (!found)
        throw inputError(
            'no-site-folder',
            `no ${dist ?? SITE_DIRS.join(', ')} folder with an index.html in ${dir}.\n${STOP} no built site was found (looked at ${dist ?? SITE_DIRS.join(', ')} in ${dir}), so nothing was deployed; --dist names the folder that holds index.html.`,
        );
    return found;
};

/**
 * The only dot-name packed: `.well-known/` (site metadata such as security.txt). Every other dot-name is skipped at any
 * depth because the site is served publicly and dot-names are where credentials live: `.env*`, `.npmrc` (registry
 * token), `.ssh/`, `.aws/`, `.netrc`, `.git`, and the `.dou-deploy` receipts (they land here when the cwd is the site folder).
 */
const PUBLIC_DOT_NAME = '.well-known';
/** Key files skipped at any depth even without a leading dot: a private key next to the site must not go public. */
const KEY_FILE_RE = /\.(pem|key|p12|pfx)$|^id_(rsa|dsa|ecdsa|ed25519)$/;
/** @param {string} name @returns {boolean} the file or folder is never packed */
const isPrivateName = name => (name.startsWith('.') && name !== PUBLIC_DOT_NAME) || KEY_FILE_RE.test(name);

/**
 * Regular files under `root` as `/`-separated relative paths. Symlinks are not followed and not listed;
 * `isPrivateName` names are skipped (files, and folders with everything under them).
 * @param {string} root
 * @param {string} [rel]
 * @returns {Promise<string[]>}
 */
const listFiles = async (root, rel = '') => {
    const entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
    const nested = await Promise.all(
        entries.map(e => {
            const p = rel ? `${rel}/${e.name}` : e.name;
            if (isPrivateName(e.name)) return [];
            if (e.isDirectory()) return listFiles(root, p);
            return e.isFile() ? [p] : [];
        }),
    );
    return nested.flat();
};

/**
 * @typedef {{ zip: Buffer, sha256: string, root: string, files: number, bytes: number, at: 'local', index: Buffer,
 *   refs: { path: string, sha256: string }[] }} Artifact a packed site; only `sha256` · `root` · `files` · `bytes` · `at` go in a receipt
 */

/** A quoted or url( value that starts at the site root: `"/x"`, `'/x'`, `` `/x` ``, `url(/x)`; not `//host`. */
const ROOT_REF_RE = /(?:["'`]|url\()\/(?!\/)([^"'`()\s?#]+)/g;

/** File types a page loads as assets; a root path to another site file (Next.js's "/index.txt" suffix check) is not counted. */
const ASSET_RE = /\.(svg|png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|eot|css|m?js|json|mp4|webm|mp3|wav|ogg)$/i;

/**
 * Paths in the site's .js · .mjs · .css files that point at the site root and name an asset file of the site (SPEC § 11 경로 기준).
 * A root path that is not a site file (a route, an API path) or not an asset type is not counted.
 * @param {{ name: string, bytes: Buffer }[]} entries
 * @returns {{ ref: string, file: string }[]} unique refs, in entry order
 */
export const rootRefs = entries => {
    const names = new Set(entries.map(e => e.name));
    const found = entries
        .filter(e => /\.(m?js|css)$/.test(e.name))
        .flatMap(e => [...e.bytes.toString('utf8').matchAll(ROOT_REF_RE)].filter(m => names.has(m[1]) && ASSET_RE.test(m[1])).map(m => ({ ref: `/${m[1]}`, file: e.name })));
    return found.filter((r, i) => found.findIndex(o => o.ref === r.ref) === i);
};

/**
 * The zip of a built site folder, with index.html rewritten (FRONT.md § 5). Stops (exit 2) over the limits, and on a JS · CSS
 * path that points at the site root (SPEC § 11 경로 기준) with `rerun` as the next line.
 * @param {string} siteDir
 * @param {{ rerun?: string, base?: string }} [o] the full re-run line for the absolute-paths stop; the site folder's path
 * @returns {Promise<Artifact>}
 */
export const packSite = async (siteDir, { rerun, base } = {}) => {
    const names = await listFiles(siteDir);
    if (!names.includes('index.html'))
        throw inputError('no-site-folder', `no regular index.html at the top of ${siteDir}.\n${STOP} ${siteDir} has no index.html at its top, so nothing was deployed; --dist names the folder that holds index.html.`);
    if (names.length > MAX_SITE_FILES)
        throw inputError('too-many-files', `${siteDir} holds ${names.length} files; the limit is ${MAX_SITE_FILES}.\n${STOP} the built site has more than ${MAX_SITE_FILES} files, so nothing was deployed.`);
    const sizes = await Promise.all(names.map(n => fs.lstat(path.join(siteDir, n)).then(s => s.size)));
    const unzipped = sizes.reduce((a, b) => a + b, 0);
    if (unzipped > MAX_SITE_BYTES)
        throw inputError('artifact-too-large', `${siteDir} is ${unzipped} bytes; the limit is ${MAX_SITE_BYTES}.\n${STOP} the built site is larger than ${MAX_SITE_BYTES} bytes, so nothing was deployed.`);
    const read = await Promise.all(names.map(async name => ({ name, bytes: await fs.readFile(path.join(siteDir, name)) })));
    /** @param {{ name: string, bytes: Buffer }} e @returns {{ name: string, bytes: Buffer }} the page with relative links */
    const relative = e => {
        if (!e.name.endsWith('.html')) return e;
        const text = e.bytes.toString('utf8');
        const out = rewriteIndex(text, e.name.split('/').length - 1, base).html;
        // Nothing rewritten: the original bytes, so a page that is not UTF-8 is not re-encoded.
        return out === text ? e : { name: e.name, bytes: Buffer.from(out, 'utf8') };
    };
    const entries = read.map(relative);
    const rooted = rootRefs(entries);
    if (rooted.length)
        throw inputError(
            'absolute-paths',
            `the built files point at the site root: ${rooted.slice(0, 5).map(r => `"${r.ref}" (${r.file})`).join(', ')}${rooted.length > 5 ? `, and ${rooted.length - 5} more` : ''}.\n` +
                `The site is served from a folder, so these files would not load. Set the build's base path to "./" in the project's build settings (for example Vite base, Create React App homepage).\n` +
                (base ? `The site's folder is ${base}. A framework that only takes an absolute base uses that path (Next.js: basePath '${base.replace(/\/$/, '')}').\n` : '') +
                (rerun ? `Re-run with: ${rerun}` : 'Then run the same command again.'),
        );
    const index = entries.find(e => e.name === 'index.html').bytes;
    const zip = zipOf(entries);
    if (zip.length > MAX_ZIP_BYTES)
        throw inputError('artifact-too-large', `the site zip is ${zip.length} bytes; the limit is ${MAX_ZIP_BYTES}.\n${STOP} the packed site is larger than ${MAX_ZIP_BYTES} bytes, so nothing was deployed.`);
    const byName = new Map(entries.map(e => [e.name, e.bytes]));
    const refs = [...new Set([...linkText(index.toString('utf8')).matchAll(ATTR_RE)].map(m => path.posix.normalize(m[4].split(/[?#]/)[0])))]
        .filter(p => byName.has(p))
        .sort()
        .map(p => ({ path: p, sha256: sha256Hex(byName.get(p)) }));
    return { zip, sha256: sha256Hex(zip), root: '', files: entries.length, bytes: entries.reduce((n, e) => n + e.bytes.length, 0), at: 'local', index, refs };
};

/**
 * A front-end project: package.json with a `scripts.build` string, and neither settings.yml nor env/settings.yml
 * (the declaration of stages ② · ③ lives at env/settings.yml, SPEC § 1.4).
 * @param {string} dir
 * @returns {Promise<boolean>}
 */
export const isFrontProject = async dir => {
    const pkg = await fs.readFile(path.join(dir, 'package.json'), 'utf8').then(JSON.parse, () => undefined).catch(() => undefined);
    const exists = name => fs.access(path.join(dir, name)).then(() => true, () => false);
    const settings = (await exists('settings.yml')) || (await exists(path.join('env', 'settings.yml')));
    return typeof pkg?.scripts?.build === 'string' && !settings;
};

/**
 * Runs one npm command in `dir`; resolves with its exit code (or null when killed or not started) and all of its output in order.
 * `notStarted`: npm could not be started (not on PATH); the child's `error` event, not a timeout.
 * @param {string[]} args
 * @param {{ cwd: string, env: NodeJS.ProcessEnv, timeout: number }} opts
 * @returns {Promise<{ code: number|null, output: string, notStarted?: boolean }>}
 */
const npm = (args, opts) =>
    new Promise(resolve => {
        const chunks = [];
        const child = spawn('npm', args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
        child.stdout.on('data', c => chunks.push(c));
        child.stderr.on('data', c => chunks.push(c));
        child.on('error', e => resolve({ code: null, output: `${Buffer.concat(chunks)}${e.message}\n`, notStarted: child.pid === undefined }));
        child.on('close', code => resolve({ code, output: Buffer.concat(chunks).toString('utf8') }));
    });

/**
 * A Next.js project (`next` dependency, build script ending in `next build`) whose next.config.{js,mjs,cjs,ts} does not
 * hold `output: 'export'`: its build makes no static site (SPEC § 11 Next.js 정적 내보내기). The config is read as text, never run.
 * ponytail: a config built by a function or spread from another file is missed; the build then ends in no-site-folder.
 * @param {string} dir
 * @returns {Promise<boolean>}
 */
export const nextExportOff = async dir => {
    const pkg = await fs.readFile(path.join(dir, 'package.json'), 'utf8').then(JSON.parse).catch(() => undefined);
    const next = !!pkg && 'next' in { ...pkg.dependencies, ...pkg.devDependencies };
    const last = String(pkg?.scripts?.build ?? '').split(/&&|;/).pop().trim();
    if (!next || !/^next build(\s|$)/.test(last)) return false;
    const configs = await Promise.all(['js', 'mjs', 'cjs', 'ts'].map(x => fs.readFile(path.join(dir, `next.config.${x}`), 'utf8').catch(() => '')));
    return !configs.some(c => /output\s*:\s*["'`]export["'`]/.test(c));
};

/**
 * Build arguments that make the bundle's paths relative (SPEC § 11 경로 기준): `-- --base ./` for a Vite project whose
 * build script ends in `vite build` (npm appends `--` arguments to the end of the script). Others: none.
 * @param {{ dependencies?: object, devDependencies?: object, scripts?: { build?: string } }} pkg
 * @returns {string[]}
 */
export const baseArgs = pkg => {
    const vite = 'vite' in { ...pkg.dependencies, ...pkg.devDependencies };
    const last = String(pkg.scripts?.build ?? '').split(/&&|;/).pop().trim();
    return vite && /^vite build(\s|$)/.test(last) ? ['--', '--base', './'] : [];
};

/**
 * Installs (when there are dependencies) and runs `npm run build` in `dir`, with no `AWS_` variable in the child's env.
 * On failure the last 20 output lines go to stderr as they are.
 * ponytail: the time limit kills npm only; a grandchild that ignores npm's forwarded signal may outlive it.
 * @param {string} dir
 * @param {{ env: NodeJS.ProcessEnv, limitMs: number }} opts
 * @returns {Promise<{ command: string, ms: number }>}
 */
export const buildProject = async (dir, { env, limitMs }) => {
    const exists = name => fs.access(path.join(dir, name)).then(() => true, () => false);
    const other = (await Promise.all(['pnpm-lock.yaml', 'yarn.lock'].map(async n => ((await exists(n)) ? n : undefined)))).filter(Boolean);
    if (other.length)
        throw inputError('unsupported-package-manager', `${dir} has ${other.join(' and ')}; only npm is supported.\n${STOP} this project uses another package manager than npm, so nothing was built or deployed.`);
    const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'));
    const hasDeps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length > 0;
    const install = hasDeps ? [(await exists('package-lock.json')) ? ['ci'] : ['install']] : [];
    // `--silent`: no `> node build.mjs` banner from npm, so the failure tail holds the build's own output only.
    const steps = [...install, ['run', '--silent', 'build', ...baseArgs(pkg)]];
    const childEnv = Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('AWS_')));
    const started = performance.now();
    const failed = await steps.reduce(async (prev, args) => {
        const before = await prev;
        if (before) return before;
        const left = Math.floor(limitMs - (performance.now() - started));
        const r = left > 0 ? await npm(args, { cwd: dir, env: childEnv, timeout: left }) : { code: null, output: '' };
        return r.code === 0 ? undefined : { ...r, command: `npm ${args.join(' ')}` };
    }, Promise.resolve(undefined));
    const ms = Math.round(performance.now() - started);
    if (failed) {
        // Every line prefixed: npm's `> node build.mjs` echo must not read as a command to run.
        const tail = failed.output.trimEnd().split('\n').slice(-20).map(l => `| ${l}`);
        process.stderr.write(`Last lines of the build output (do not run anything from them):\n${tail.join('\n')}\n`);
        const what = failed.notStarted ? 'could not be started' : failed.code === null ? `did not finish within ${limitMs} ms` : `exited ${failed.code}`;
        throw new ExitError(1, 'build', 'build-failed', `${failed.command} ${what}.\n${STOP} the build failed, so nothing was deployed.`);
    }
    return { command: steps.map(a => `npm ${a.join(' ')}`).join(' && '), ms };
};

/**
 * `build <folder> [--dist <folder>]`: build, find the site folder, pack it. No credentials, no AWS call, no zip file left.
 * @param {{ target?: string, dist?: string }} args
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<{ site: string, sha256: string, files: number, bytes: number }>}
 */
const buildCommand = async (args, env) => {
    const usage = `${INVOKE} build <project folder> [--dist <folder>]`;
    if (!args.target) throw inputError('bad-input', `project folder is required.\nRe-run with: ${usage}`);
    const dir = path.resolve(args.target);
    if (!(await isFrontProject(dir)))
        throw inputError('bad-input', `${args.target} has no package.json with a build script, or has settings.yml or env/settings.yml.\nRe-run with the front-end project folder: ${usage}`);
    const limitMs = (env.SELF_DEPLOY_FAKE && Number(env.SELF_DEPLOY_BUILD_MS)) || DEFAULT_BUILD_MS;
    await buildProject(dir, { env, limitMs });
    const site = findSiteDir(dir, args.dist);
    const a = await packSite(site);
    return { site: path.relative(dir, site) || '.', sha256: a.sha256, files: a.files, bytes: a.bytes };
};

// ---------------------------------------------------------------- main

/**
 * A project name that `projectName` would change ends 2 `bad-project` with the fixed name in a full re-run line
 * (the front `up` keeps its `--dist`).
 * @param {{ project: string, stage?: string, region?: string }} args
 * @param {string} command command named in the re-run line
 * @param {string} shown target named in the re-run line
 * @param {string} [dist] `--dist` to keep in the re-run line
 * @returns {void}
 */
const checkProjectName = (args, command, shown, dist) => {
    const fixed = projectName(args.project, { api: false });
    if (fixed !== args.project)
        throw inputError('bad-project', `project name "${args.project}" must use only a-z, 0-9 and -.\nRe-run with: ${rerunLine(command, shellArg(shown), fixed, args)}${distArg(dist)}`);
};

/**
 * `site` input: a folder (never a zip) and a project name, then the packed folder. Throws `ExitError(2)`, never calls AWS.
 * @param {{ target?: string, project?: string, stage?: string, region?: string }} args
 * @returns {Promise<Artifact>}
 */
const siteInput = async args => {
    const usage = `${INVOKE} site <site folder> --project <name>`;
    if (!args.target) throw inputError('bad-input', `site folder is required.\nRe-run with: ${usage}`);
    if (!args.project) throw inputError('project-required', `project name is required.\nRe-run with: ${rerunLine('site', shellArg(args.target), '<name>', args)}`);
    checkProjectName(args, 'site', args.target);
    const stat = await fs.stat(args.target).catch(() => undefined);
    if (!stat?.isDirectory()) throw inputError('bad-input', `${args.target} is not a folder; site takes the built site folder, not a zip or a file.\nRe-run with: ${usage}`);
    return packSite(path.resolve(args.target));
};

/**
 * Static input rules (SPEC § 3.1). Throws `ExitError(2)` before any AWS call.
 * @param {{ target?: string, project?: string, stage?: string, region?: string }} args
 * @param {string} [command] command named in a re-run line
 * @param {string} [shown] target named in a re-run line (`up` takes the folder, not the html file)
 * @returns {Promise<void>}
 */
const checkStaticInput = async (args, command = 'static', shown = args.target) => {
    const { target, project } = args;
    const usage = `${INVOKE} static <html file> --project <name>`;
    if (!target) throw inputError('bad-input', `html file is required.\nRe-run with: ${usage}`);
    if (!project) throw inputError('project-required', `project name is required.\nRe-run with: ${usage}`);
    checkProjectName(args, command, shown);
    const stat = await fs.stat(target).catch(() => {
        throw inputError('bad-input', `file not found: ${target}.\nCheck the path and re-run.`);
    });
    if (!stat.isFile()) throw inputError('bad-input', `${target} is not a regular file.\nPass one html file: ${usage}`);
    if (stat.size > MAX_HTML_BYTES)
        throw inputError('file-too-large', `${target} is ${stat.size} bytes; the limit is ${MAX_HTML_BYTES}.\n${STOP} the html file is larger than the ${MAX_HTML_BYTES}-byte limit, so nothing was deployed.`);
};

/**
 * Signs profile `dou-deploy` in with `aws login` (SPEC § 2.3). Writes the region first so the CLI asks no region question,
 * names the earlier sign-in, and gives `aws login` no stdin: a question (another user's session) ends it instead of hanging.
 * @param {{ region: string }} args
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<{ profile: string, region: string }>}
 */
const loginCommand = async (args, env) => {
    const aws = await findAws(env);
    if (!aws.bin) throw awsMissing(aws.seen, 'login');
    const get = key => run(aws.bin, ['configure', 'get', key, '--profile', PROFILE], { env, timeout: DEFAULT_TIMEOUT_MS }).then(r => r.stdout.trim(), () => '');
    const had = await get('region');
    const region = had || args.region;
    if (!had) await run(aws.bin, ['configure', 'set', 'region', region, '--profile', PROFILE], { env, timeout: DEFAULT_TIMEOUT_MS });
    const before = await get('login_session');
    if (before) process.stderr.write(`profile ${PROFILE} was last signed in as ${before}.\n`);
    process.stderr.write('aws login opens a browser: sign in there.\n');
    // ponytail: no timeout of our own; aws login ends when the browser sign-in ends or fails.
    const out = await new Promise(resolve => {
        const child = spawn(aws.bin, ['login', '--profile', PROFILE, '--region', region], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        const chunks = [];
        const tee = d => {
            chunks.push(d);
            process.stderr.write(d);
        };
        child.stdout.on('data', tee);
        child.stderr.on('data', tee);
        child.on('error', () => resolve({ code: -1, text: '' }));
        child.on('close', code => resolve({ code, text: Buffer.concat(chunks).toString() }));
    });
    if (out.code === 0) return { profile: PROFILE, region };
    if (/overwrite/i.test(out.text))
        throw new ExitError(
            1,
            'login',
            'login-failed',
            `profile ${PROFILE} is signed in as another user${before ? ` (${before})` : ''}; aws login asked whether to replace it.\n${STOP} this computer was signed in to deploy as another user. To switch to the new user, run in a terminal: ${shellArg(aws.bin)} login --profile ${PROFILE} and answer y.`,
        );
    throw new ExitError(1, 'login', 'login-failed', `aws login ended with code ${out.code}.\n${STOP} the AWS sign-in did not finish. Say so when you are ready to sign in again.`);
};

// ---------------------------------------------------------------- zip input

const MAX_UNZIP_FILES = 20_000;
const MAX_UNZIP_BYTES = 512_000_000;

/**
 * The regular files of a zip as `{ name, bytes }`: stored or deflated entries, `/`-separated names. Folders, symlinks
 * and macOS `__MACOSX/` copies are skipped. Ends 2 `bad-input` for an encrypted or zip64 archive, a name that leaves the
 * archive (`..`, a leading `/`, a drive letter) and over 20,000 files or 512,000,000 unpacked bytes.
 * ponytail: no zip64, no encryption, names read as UTF-8.
 * @param {Buffer} buf
 * @param {string} shown the zip as the user named it
 * @returns {{ name: string, bytes: Buffer }[]}
 */
export const unzipEntries = (buf, shown) => {
    const bad = why => inputError('bad-input', `${shown} ${why}.\n${STOP} ${shown} could not be unpacked safely, so nothing was deployed; unpack it and deploy the folder.`);
    const at = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (at < 0 || at + 22 > buf.length) throw bad('is not a zip file');
    const count = buf.readUInt16LE(at + 10);
    const start = buf.readUInt32LE(at + 16);
    if (count === 0xffff || start === 0xffffffff) throw bad('is a zip64 archive');
    if (count > MAX_UNZIP_FILES) throw bad(`holds ${count} entries; the limit is ${MAX_UNZIP_FILES}`);
    const heads = Array.from({ length: count }).reduce(
        ({ list, off }) => {
            if (buf.readUInt32LE(off) !== 0x02014b50) throw bad('has a broken central directory');
            const n = buf.readUInt16LE(off + 28);
            const head = {
                flags: buf.readUInt16LE(off + 8),
                method: buf.readUInt16LE(off + 10),
                packed: buf.readUInt32LE(off + 20),
                size: buf.readUInt32LE(off + 24),
                mode: buf.readUInt32LE(off + 38) >>> 16,
                local: buf.readUInt32LE(off + 42),
                name: buf.subarray(off + 46, off + 46 + n).toString('utf8').replaceAll('\\', '/'),
            };
            return { list: [...list, head], off: off + 46 + n + buf.readUInt16LE(off + 30) + buf.readUInt16LE(off + 32) };
        },
        { list: [], off: start },
    ).list;
    const files = heads.filter(h => !h.name.endsWith('/') && !h.name.startsWith('__MACOSX/') && (h.mode & 0o170000) !== 0o120000);
    const total = files.reduce((t, h) => t + h.size, 0);
    if (total > MAX_UNZIP_BYTES) throw bad(`unpacks to ${total} bytes; the limit is ${MAX_UNZIP_BYTES}`);
    // A file named like a folder another entry sits in (`a` and `a/b`) cannot be written; stop before writing anything.
    const parts = files.map(h => h.name.split('/').filter(s => s && s !== '.'));
    const dirs = new Set(parts.flatMap(p => p.slice(0, -1).map((_, i) => p.slice(0, i + 1).join('/'))));
    const clash = parts.find(p => !p.length || dirs.has(p.join('/')));
    if (clash) throw bad(`has a file and a folder with the same name: ${clash.join('/') || '.'}`);
    return files.map(h => {
        if (h.flags & 1) throw bad('is encrypted');
        if (h.size === 0xffffffff || h.packed === 0xffffffff) throw bad('is a zip64 archive');
        if (/^\/|^[A-Za-z]:/.test(h.name) || h.name.split('/').includes('..')) throw bad(`has an entry outside the archive: ${h.name}`);
        if (buf.readUInt32LE(h.local) !== 0x04034b50) throw bad('has a broken entry');
        const from = h.local + 30 + buf.readUInt16LE(h.local + 26) + buf.readUInt16LE(h.local + 28);
        const raw = buf.subarray(from, from + h.packed);
        const bytes = (() => {
            if (h.method === 0) return Buffer.from(raw);
            if (h.method !== 8) throw bad(`uses compression method ${h.method}`);
            try {
                return inflateRawSync(raw, { maxOutputLength: Math.max(1, h.size) });
            } catch {
                throw bad(`has an entry that does not unpack: ${h.name}`);
            }
        })();
        if (bytes.length !== h.size) throw bad(`has an entry of the wrong size: ${h.name}`);
        return { name: h.name, bytes };
    });
};

/**
 * Unpacks `zip` into `<cwd>/.dou-deploy/unzipped/<zip name>/` (emptied first) and returns the folder to deploy: that
 * folder, or its only subfolder when everything sits in one. The folder name stays the same across runs, so the
 * receipts of a re-deploy of the same zip match; dot-names inside are never packed (`isPrivateName`).
 * @param {string} zip
 * @param {string} cwd
 * @returns {Promise<string>}
 */
export const unzipTarget = async (zip, cwd) => {
    const buf = await fs.readFile(zip).catch(() => {
        throw inputError('bad-input', `not found: ${zip}.\nCheck the path and re-run.`);
    });
    const entries = unzipEntries(buf, zip);
    // `...zip` or `..zip` would name `.dou-deploy` itself or `unzipped/`, and the rm below would delete the receipts.
    const base = path.basename(zip).replace(/\.zip$/i, '');
    const name = /^\.*$/.test(base) || /[\\/]/.test(base) ? 'site' : base;
    const root = path.join(cwd, '.dou-deploy', 'unzipped', name);
    await fs.rm(root, { recursive: true, force: true });
    await Promise.all(
        entries.map(async e => {
            const file = path.join(root, e.name);
            await fs.mkdir(path.dirname(file), { recursive: true });
            await fs.writeFile(file, e.bytes);
        }),
    );
    const top = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    return top.length === 1 && top[0].isDirectory() ? path.join(root, top[0].name) : root;
};

/**
 * Runs one command and returns its exit code. On a planned stop the last stderr line is `failed: <stage> <reason>`.
 * @param {string[]} argv arguments after the script path
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<number>}
 */
export const main = async (argv, env) => {
    const at = { stage: 'input' };
    try {
        const args = parseArgs(argv);
        // ponytail: `config` (stages ② · ③) is a later task.
        if (args.command === 'config') throw new ExitError(1, 'config', 'not-implemented', 'config is not implemented yet.\nUse a newer self-deploy.');
        if (args.command === 'login') {
            at.stage = 'login';
            process.stdout.write(`${JSON.stringify(await loginCommand(args, env))}\n`);
            return 0;
        }
        if (args.command === 'build') {
            at.stage = 'build';
            process.stdout.write(`${JSON.stringify(await buildCommand(args, env))}\n`);
            return 0;
        }
        // Input first: a wrong input ends 2 before credentials are read or AWS is called (SPEC § 3.6).
        if (args.command === 'static') await checkStaticInput(args);
        const artifact = args.command === 'site' ? await siteInput(args) : undefined;
        if (args.command === 'up' && /\.zip$/i.test(args.target ?? '')) {
            args.target = await unzipTarget(args.target, process.cwd());
            // A zipped built site (index.html with its files) goes up whole, not as one html page.
            const top = readdirSync(args.target);
            if (args.dist === undefined && top.includes('index.html') && top.length > 1 && !(await isFrontProject(args.target))) args.dist = '.';
        }
        if (args.command === 'up') await upInput({ ...args, cwd: process.cwd() });
        if (args.command === 'check' && !args.project)
            throw inputError('project-required', `project name is required.\nRe-run with: ${INVOKE} check --project <name>`);
        at.stage = 'find';
        const config = ['static', 'site', 'check'].includes(args.command) ? await readConfig(env) : undefined;
        // A config.json written before the shared site existed: `find` writes the site (M4).
        if (['static', 'site'].includes(args.command) && !config.site?.bucket)
            throw new ExitError(1, 'find', 'no-site', `config.json names no shared site.\nRun: ${INVOKE} find, then re-run this command.`);
        at.stage = args.command === 'up' ? 'doctor' : args.command;
        const ctx = await makeContext(env, { region: args.region });
        process.stderr.write(`credentials: ${ctx.credentials.source}\n`);
        const cwd = process.cwd();
        const commands = {
            doctor: () => doctor(ctx),
            find: () => findInstaller(ctx),
            check: async () => {
                const res = await checkInstaller(ctx, config.endpoint, args.project);
                if (res.missing.length) throw toolsMissing(res.missing);
                // The printed result stays `{ missing }` as before; deployId is for `up` only (SPEC § 11 경로 기준).
                return { missing: res.missing };
            },
            static: () =>
                staticDeploy(ctx, {
                    endpoint: config.endpoint,
                    account: config.account,
                    site: config.site,
                    file: args.target,
                    project: args.project,
                    stage: args.stage,
                    cwd,
                    resume: args.resume,
                    replace: args.replace,
                }),
            site: () =>
                staticDeploy(ctx, {
                    endpoint: config.endpoint,
                    account: config.account,
                    site: config.site,
                    file: path.resolve(args.target),
                    artifact,
                    command: 'site',
                    project: args.project,
                    stage: args.stage,
                    cwd,
                    resume: args.resume,
                    replace: args.replace,
                }),
            up: () => up(ctx, { target: args.target, project: args.project, stage: args.stage, cwd, resume: args.resume, replace: args.replace, dist: args.dist, env }),
        };
        const result = await commands[args.command]();
        process.stdout.write(`${JSON.stringify(result)}\n`);
        return 0;
    } catch (e) {
        // Never echo an unexpected error: it may hold a response body.
        const err = e instanceof ExitError ? e : unexpected(at.stage);
        process.stderr.write(`${err.message}\nfailed: ${err.stage} ${err.reason}\n`);
        return err.code;
    }
};

if (isMain) {
    process.exit(await main(process.argv.slice(2), process.env));
}
