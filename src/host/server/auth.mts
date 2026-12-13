import { randomInt, randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { JsonStore, writePrivate } from "./storage.mjs";
import {
  check,
  equal,
  hash,
  passwordHash,
  secret,
  verifyPassword,
} from "./security.mjs";

type Device = {
  id: string;
  name: string;
  platform: "desktop" | "ios" | "android" | "web";
  hash: string;
  createdAt: string;
  revokedAt: string | null;
  lastSeenAt: string;
};
type Session = { hash: string; expiresAt: number };
type AuthState = {
  version: 1;
  admin: Awaited<ReturnType<typeof passwordHash>> | null;
  sessions: Session[];
  devices: Device[];
  pairing: (Session & { id: string })[];
};

const publicDevice = ({
  id,
  name,
  platform,
  createdAt,
  revokedAt,
  lastSeenAt,
}: Device) => ({ id, name, platform, createdAt, revokedAt, lastSeenAt });
const normalizeKey = (value: unknown) =>
  typeof value === "string" ? value.replace(/[\s-]/g, "").toUpperCase() : "";
export function validDeviceName(value: unknown): asserts value is string {
  check(
    typeof value === "string" && value.trim().length > 0 && value.length <= 80,
    400,
    "设备名称需要 1–80 个字符",
  );
}

export class Auth {
  readonly dataDir: string;
  readonly sessionMs: number;
  readonly pairingMs: number;
  readonly store: JsonStore<AuthState>;
  readonly touchWrites = new Map<string, Promise<void>>();
  declare setupKey?: string | null;
  constructor(
    dataDir: string,
    { sessionMs = 12 * 60 * 60_000, pairingMs = 5 * 60_000 } = {},
  ) {
    this.dataDir = dataDir;
    this.sessionMs = sessionMs;
    this.pairingMs = pairingMs;
    this.store = new JsonStore<AuthState>(join(dataDir, "auth.json"), {
      version: 1,
      admin: null,
      sessions: [],
      devices: [],
      pairing: [],
    });
  }
  async load() {
    await this.store.load();
    if (!this.initialized) {
      const filename = join(this.dataDir, "setup-key");
      this.setupKey = await readFile(filename, "utf8")
        .then((value) => value.trim())
        .catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
      if (!this.setupKey) {
        this.setupKey = secret();
        await writePrivate(filename, `${this.setupKey}\n`);
      }
    }
    return this;
  }
  get initialized() {
    return Boolean(this.store.value.admin);
  }
  async setup(key: unknown, password: unknown) {
    check(!this.initialized, 409, "管理员已经设置");
    check(equal(key, this.setupKey), 401, "初始化 Key 无效");
    const admin = await passwordHash(password);
    const token = secret();
    await this.store.mutate((state) => {
      check(!state.admin, 409, "管理员已经设置");
      state.admin = admin;
      state.sessions = [
        { hash: hash(token), expiresAt: Date.now() + this.sessionMs },
      ];
    });
    this.setupKey = null;
    await rm(join(this.dataDir, "setup-key"), { force: true });
    return token;
  }
  async login(password: unknown) {
    const admin = this.store.value.admin;
    check(admin, 409, "请先设置管理员");
    check(
      await verifyPassword(password, admin),
      401,
      "管理员密码不正确",
    );
    const token = secret();
    await this.store.mutate((state) => {
      state.sessions = state.sessions
        .filter((item) => item.expiresAt > Date.now())
        .slice(-19);
      state.sessions.push({
        hash: hash(token),
        expiresAt: Date.now() + this.sessionMs,
      });
    });
    return token;
  }
  adminSession(token: unknown) {
    if (typeof token !== "string") return false;
    const fingerprint = hash(token);
    const now = Date.now();
    return this.store.value.sessions.some(item => item.hash === fingerprint && item.expiresAt > now);
  }
  async logout(token: string) {
    await this.store.mutate((state) => {
      state.sessions = state.sessions.filter(
        (item) => item.hash !== hash(token),
      );
    });
  }
  async createPairing() {
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const expiresAt = Date.now() + this.pairingMs;
    const id = randomUUID();
    const pairingKey = await this.store.mutate((state) => {
      let key: string;
      state.pairing = state.pairing
        .filter((item) => item.expiresAt > Date.now())
        .slice(-19);
      do { key = Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join(""); }
      while (state.pairing.some(item => item.hash === hash(key)));
      state.pairing.push({ id, hash: hash(key), expiresAt });
      return key;
    });
    return {
      id,
      pairingKey,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }
  pairingKeys() {
    return this.store.value.pairing
      .filter((item) => item.expiresAt > Date.now())
      .map(({ id, expiresAt }) => ({ id, expiresAt }));
  }
  /**
   * Pairs a client with a one-time code. `web` is set only by the Host's own web client sign-in;
   * clients pairing through /connect/pair are desktops, Android phones or iOS devices.
   */
  async pair({ pairingKey, deviceName, platform, clientKind }: Record<string, unknown>, { web = false } = {}) {
    validDeviceName(deviceName);
    let kind: Device["platform"];
    if (web) kind = "web";
    else {
      check(
        platform === "desktop" || platform === "ios",
        400,
        "设备类型应为 desktop 或 ios",
      );
      kind = platform === "desktop" && clientKind === "android" ? "android" : platform;
    }
    return this.addDevice(deviceName, kind, state => {
      const index = state.pairing.findIndex(
        (item) =>
          item.hash === hash(normalizeKey(pairingKey)) &&
          item.expiresAt > Date.now(),
      );
      check(index >= 0, 401, "配对码无效、已使用或已过期");
      return () => state.pairing.splice(index, 1);
    });
  }
  /** A browser opened from the signed-in admin page; the administrator needs no pairing code. */
  async addWebDevice(deviceName: unknown) {
    return this.addDevice(deviceName, "web", () => () => {});
  }
  async addDevice(deviceName: unknown, platform: Device["platform"], authorize: (state: AuthState) => () => void) {
    validDeviceName(deviceName);
    const token = secret();
    const id = randomUUID();
    await this.store.mutate((state) => {
      const consume = authorize(state);
      check(
        state.devices.filter((item) => !item.revokedAt).length < 100,
        409,
        "设备数量已达上限，请先撤销不用的设备",
      );
      consume();
      state.devices.push({
        id,
        name: deviceName.trim(),
        platform,
        hash: hash(token),
        createdAt: new Date().toISOString(),
        revokedAt: null,
        lastSeenAt: new Date().toISOString(),
      });
    });
    return { deviceId: id, token };
  }
  authenticate(token: unknown) {
    if (typeof token !== "string") return null;
    const fingerprint = hash(token);
    const device = this.store.value.devices.find(
      (item) => !item.revokedAt && item.hash === fingerprint,
    );
    return device ? publicDevice(device) : null;
  }
  device(id: string) {
    return this.store.value.devices.find(
      (item) => item.id === id && !item.revokedAt,
    );
  }
  devices() {
    return this.store.value.devices.map(publicDevice);
  }
  async touch(id: string) {
    const device = this.device(id);
    if (!device || Date.now() - Date.parse(device.lastSeenAt ?? 0) < 60_000)
      return;
    // One page load can request many resources before the first fsync has finished.
    const inflight = this.touchWrites.get(id);
    if (inflight) return inflight;
    const pending = this.store.mutate((state) => {
      const current = state.devices.find(
        (item) => item.id === id && !item.revokedAt,
      );
      if (current) current.lastSeenAt = new Date().toISOString();
    });
    this.touchWrites.set(id, pending);
    try { await pending; } finally { this.touchWrites.delete(id); }
  }
  async revoke(id: string) {
    await this.store.mutate((state) => {
      const device = state.devices.find((item) => item.id === id);
      check(device, 404, "设备不存在");
      device.revokedAt ??= new Date().toISOString();
    });
  }
}
