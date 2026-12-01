import { readFileSync } from 'node:fs';
export class HeadscaleError extends Error {
    status;
    detail;
    constructor(message, status, detail) {
        super(message);
        this.name = 'HeadscaleError';
        this.status = status;
        this.detail = detail;
    }
}
function asString(value) {
    if (typeof value === 'string' && value !== '')
        return value;
    if (typeof value === 'number' && Number.isFinite(value))
        return String(value);
    return undefined;
}
function asArray(value) {
    return Array.isArray(value) ? value : [];
}
function asStringList(value) {
    return asArray(value).filter((item) => typeof item === 'string' && item !== '');
}
function uniqueStrings(...lists) {
    const seen = new Set();
    const out = [];
    for (const list of lists) {
        for (const item of list) {
            if (!seen.has(item)) {
                seen.add(item);
                out.push(item);
            }
        }
    }
    return out;
}
function extractErrorDetail(text) {
    const trimmed = text.trim();
    if (trimmed === '')
        return undefined;
    try {
        const parsed = JSON.parse(trimmed);
        const msg = asString(parsed.message) ?? asString(parsed.error);
        if (msg !== undefined)
            return msg;
    }
    catch {
        // 非 JSON 错误体，取前 300 字符。
    }
    return trimmed.slice(0, 300);
}
function normalizePreAuthKey(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return undefined;
    const record = value;
    const id = asString(record.id);
    const key = asString(record.key);
    if (id === undefined || key === undefined)
        return undefined;
    return {
        id,
        key,
        reusable: record.reusable === true,
        ephemeral: record.ephemeral === true,
        used: record.used === true,
        ...(asString(record.expiration) !== undefined ? { expiration: asString(record.expiration) } : {}),
        ...(asString(record.createdAt) !== undefined ? { createdAt: asString(record.createdAt) } : {}),
        aclTags: asStringList(record.aclTags ?? record.acl_tags),
    };
}
function normalizeNode(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return undefined;
    const record = value;
    const id = asString(record.id);
    const name = asString(record.name);
    if (id === undefined || name === undefined)
        return undefined;
    const givenName = asString(record.givenName ?? record.given_name) ?? name;
    const preAuth = record.preAuthKey ?? record.pre_auth_key;
    const preAuthRecord = typeof preAuth === 'object' && preAuth !== null && !Array.isArray(preAuth)
        ? preAuth
        : undefined;
    const preAuthKeyId = preAuthRecord === undefined ? undefined : asString(preAuthRecord.id);
    const preAuthKey = preAuthRecord === undefined ? undefined : asString(preAuthRecord.key);
    const tags = uniqueStrings(asStringList(record.tags), asStringList(record.forcedTags ?? record.forced_tags), asStringList(record.validTags ?? record.valid_tags));
    const availableRoutes = uniqueStrings(asStringList(record.availableRoutes ?? record.available_routes));
    const approvedRoutes = uniqueStrings(asStringList(record.approvedRoutes ?? record.approved_routes));
    const subnetRoutes = uniqueStrings(asStringList(record.subnetRoutes ?? record.subnet_routes));
    const lastSeen = asString(record.lastSeen ?? record.last_seen);
    const createdAt = asString(record.createdAt ?? record.created_at);
    return {
        id,
        name,
        givenName,
        ipAddresses: asStringList(record.ipAddresses ?? record.ip_addresses),
        online: record.online === true,
        tags,
        availableRoutes,
        approvedRoutes,
        subnetRoutes,
        ...(lastSeen !== undefined ? { lastSeen } : {}),
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(preAuthKeyId !== undefined ? { preAuthKeyId } : {}),
        ...(preAuthKey !== undefined ? { preAuthKey } : {}),
    };
}
export class HeadscaleClient {
    options;
    fetchImpl;
    timeoutMs;
    logger;
    userId;
    constructor(options) {
        this.options = options;
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.timeoutMs = options.timeoutMs ?? 10_000;
        this.logger = options.logger;
    }
    apiKey() {
        // API key 只在此处读取，不进日志、不进错误信息。
        const key = readFileSync(this.options.apiKeyFile, 'utf8').trim();
        if (key === '')
            throw new HeadscaleError('headscale API key file is empty');
        return key;
    }
    url(path) {
        return `${this.options.apiUrl.replace(/\/+$/, '')}${path}`;
    }
    async request(method, path, body) {
        const headers = { authorization: `Bearer ${this.apiKey()}` };
        if (body !== undefined)
            headers['content-type'] = 'application/json';
        let response;
        try {
            response = await this.fetchImpl(this.url(path), {
                method,
                headers,
                ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
                signal: AbortSignal.timeout(this.timeoutMs),
            });
        }
        catch (error) {
            throw new HeadscaleError(`headscale ${method} ${path} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        const text = await response.text();
        if (!response.ok) {
            const detail = extractErrorDetail(text);
            throw new HeadscaleError(`headscale ${method} ${path} failed: HTTP ${response.status}${detail !== undefined ? ` (${detail})` : ''}`, response.status, detail);
        }
        if (text.trim() === '')
            return {};
        try {
            return JSON.parse(text);
        }
        catch {
            throw new HeadscaleError(`headscale ${method} ${path} returned invalid JSON`, response.status);
        }
    }
    /** 解析 user：纯数字直接当 id，否则按 name 查询（GET /api/v1/user?name=...）。 */
    async resolveUserId() {
        if (this.userId !== undefined)
            return this.userId;
        if (/^\d+$/.test(this.options.user)) {
            this.userId = this.options.user;
            return this.userId;
        }
        const body = await this.request('GET', `/api/v1/user?name=${encodeURIComponent(this.options.user)}`);
        const users = asArray(body.users);
        for (const entry of users) {
            if (typeof entry !== 'object' || entry === null)
                continue;
            const record = entry;
            const id = asString(record.id);
            const name = asString(record.name);
            if (name === this.options.user && id !== undefined) {
                this.userId = id;
                return id;
            }
        }
        throw new HeadscaleError(`headscale user not found: ${this.options.user}`);
    }
    /** POST /api/v1/preauthkey：一次性、非 ephemeral，带 aclTags。 */
    async createPreAuthKey(input) {
        const expiration = typeof input.expiration === 'string' ? input.expiration : input.expiration.toISOString();
        const body = {
            user: await this.resolveUserId(),
            reusable: false,
            ephemeral: false,
            expiration,
            aclTags: [...input.aclTags],
        };
        const response = await this.request('POST', '/api/v1/preauthkey', body);
        const preAuthKey = normalizePreAuthKey(response.preAuthKey);
        if (preAuthKey === undefined) {
            throw new HeadscaleError('headscale create preauthkey response is missing preAuthKey');
        }
        return preAuthKey;
    }
    /** POST /api/v1/preauthkey/expire。 */
    async expirePreAuthKey(id) {
        await this.request('POST', '/api/v1/preauthkey/expire', { id: String(id) });
    }
    /** GET /api/v1/node。 */
    async listNodes() {
        const response = await this.request('GET', '/api/v1/node');
        const nodes = asArray(response.nodes);
        const normalized = [];
        for (const node of nodes) {
            const value = normalizeNode(node);
            if (value !== undefined)
                normalized.push(value);
        }
        return normalized;
    }
    /** 按 pre-auth key id 或明文 key 找到已注册节点（清理与绑定用）。 */
    async findNodeByPreAuthKey(input) {
        const id = input.id === undefined ? undefined : String(input.id);
        const nodes = await this.listNodes();
        return nodes.find(node => {
            if (id !== undefined && node.preAuthKeyId === id)
                return true;
            if (input.key !== undefined && node.preAuthKey === input.key)
                return true;
            return false;
        });
    }
    /** DELETE /api/v1/node/{nodeId}。 */
    async deleteNode(id) {
        await this.request('DELETE', `/api/v1/node/${encodeURIComponent(String(id))}`);
    }
    /** POST /api/v1/node/{nodeId}/tags：全量更新节点 tags。 */
    async setNodeTags(id, tags) {
        await this.request('POST', `/api/v1/node/${encodeURIComponent(String(id))}/tags`, {
            tags: [...tags],
        });
    }
    /** POST /api/v1/node/{nodeId}/approve_routes：全量更新节点已审批路由。 */
    async approveNodeRoutes(id, routes) {
        await this.request('POST', `/api/v1/node/${encodeURIComponent(String(id))}/approve_routes`, {
            routes: [...routes],
        });
    }
    /** POST /api/v1/node/{nodeId}/rename/{newName}。 */
    async renameNode(id, newName) {
        await this.request('POST', `/api/v1/node/${encodeURIComponent(String(id))}/rename/${encodeURIComponent(newName)}`);
    }
    /** POST /api/v1/node/{nodeId}/expire。 */
    async expireNode(id) {
        await this.request('POST', `/api/v1/node/${encodeURIComponent(String(id))}/expire`);
    }
    /** GET /api/v1/policy：读取当前生效策略。database 模式初始空库时返回 empty: true。 */
    async getPolicy() {
        try {
            const response = (await this.request('GET', '/api/v1/policy'));
            const policy = typeof response.policy === 'string' ? response.policy : '';
            const updatedAt = asString(response.updatedAt) ?? null;
            return { policy, updatedAt };
        }
        catch (error) {
            if (error instanceof HeadscaleError &&
                error.detail !== undefined &&
                /acl policy not found/i.test(error.detail)) {
                return { policy: '', updatedAt: null, empty: true };
            }
            throw error;
        }
    }
    /** PUT /api/v1/policy：仅 policy.mode=database 下可用。 */
    async setPolicy(policy) {
        const response = (await this.request('PUT', '/api/v1/policy', { policy }));
        return {
            policy: typeof response.policy === 'string' ? response.policy : policy,
            updatedAt: asString(response.updatedAt) ?? null,
        };
    }
    /** POST /api/v1/policy/check：使用 Headscale 运行时校验策略与 tests 断言。 */
    async checkPolicy(policy) {
        try {
            await this.request('POST', '/api/v1/policy/check', { policy });
            return { ok: true };
        }
        catch (error) {
            if (error instanceof HeadscaleError && (error.status === 400 || error.status === 422)) {
                return { ok: false, message: error.detail ?? error.message };
            }
            throw error;
        }
    }
}
