type Profile = { displayName: string; avatarDataUrl: string | null; hostName: string };
type HostProfile = Pick<Profile, 'displayName'> & Partial<Profile> & { updatedAt?: unknown };
type Account = { email: string; displayName?: string; profilePictureUrl?: string | null; freshness?: number };
type Options<T> = {
  request(path: '/local/profile', body: Pick<Profile, 'displayName' | 'avatarDataUrl'> | null,
    signal: AbortSignal, method: 'GET' | 'PUT'): Promise<unknown>;
  window: { isDestroyed(): boolean; webContents: { send(channel: string, value: T): void } };
  auth: T;
  server: string;
  onChange?(): void;
};

// The shared Host profile is the single local account; it is not a cloud identity.
export function createProfile<T extends Account>({ request, window, auth, server, onChange }: Options<T>) {
  let avatar: string | null = null;
  let last = '';
  let pending: Promise<T> | null = null;
  let current: Profile | null = null;
  auth.email = '';
  const apply = (value: HostProfile) => {
    current = { displayName: value.displayName, avatarDataUrl: value.avatarDataUrl ?? null,
      hostName: value.hostName || 'Grok Bot Host' };
    const next = JSON.stringify([current, value.updatedAt]);
    if (next === last) return { ...auth };
    last = next; avatar = value.avatarDataUrl ?? null;
    Object.assign(auth, { displayName: value.displayName, profilePictureUrl: avatar,
      freshness: Date.now() });
    if (!window.isDestroyed()) window.webContents.send('dune-rpc:main:e:cursor-auth-changed', { ...auth });
    onChange?.();
    return { ...auth };
  };
  const refresh = () => {
    pending ??= request('/local/profile', null, AbortSignal.timeout(10000), 'GET')
      .then(value => apply(value as HostProfile)).finally(() => { pending = null; });
    return pending;
  };
  // Profile availability does not change the saved device's pairing state.
  // The gateway handles 401 revocation; temporary network or Host failures must
  // not send the original first-run gate into its signed-out/onboarding branch.
  const refreshIdentity = async () => {
    try { await refresh(); } catch (error) { if (error && typeof error === 'object' && 'httpStatus' in error && error.httpStatus === 401) throw error; }
  };
  let updates: Promise<undefined | T> = Promise.resolve(undefined);
  const update = (value: Partial<Pick<Profile, 'displayName' | 'avatarDataUrl'>>) => {
    updates = updates.catch(() => {}).then(async () => {
      const current = await request('/local/profile', null, AbortSignal.timeout(10000), 'GET') as HostProfile;
      return apply(await request('/local/profile', {
        displayName: current.displayName, avatarDataUrl: current.avatarDataUrl ?? null, ...value,
      }, AbortSignal.timeout(15000), 'PUT') as HostProfile);
    });
    return updates;
  };
  return {
    refresh,
    current: () => current && { ...current },
    handlers: {
      getCursorAuthStatus: async () => { await refreshIdentity(); return { ...auth }; },
      getCursorAvatar: async () => { await refreshIdentity(); return avatar; },
      updateCursorAccountName: ({ name }: { name: string }) => update({ displayName: name }),
      updateCursorProfilePhoto: ({ photo }: { photo: { contentType: string; bytes: Uint8Array | number[] } }) => update({ avatarDataUrl: `data:${photo.contentType};base64,${Buffer.from(photo.bytes).toString('base64')}` }),
      getLocalAccountServer: () => server,
    },
  };
}
