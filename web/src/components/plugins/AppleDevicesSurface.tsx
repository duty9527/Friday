import { SelectField, SelectItem } from '@/components/ui/select-field';
import { errorText, timestamp } from '@friday/web/shared/format.js';
import {
  BatteryChargingIcon,
  BatteryFullIcon,
  BatteryIcon,
  BatteryLowIcon,
  BatteryMediumIcon,
  BellRingIcon,
  HeadphonesIcon,
  LaptopIcon,
  LogOutIcon,
  MapPinIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  SmartphoneIcon,
  TabletIcon,
  WatchIcon,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ConfirmActionDialog } from '@/components/shared/ConfirmActionDialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { useFriday } from '@/lib/friday-store';
import { notify } from '@/lib/notify';

interface ApplePlaceMatch {
  name: string;
  distanceMeters: number;
  radiusMeters: number;
  inside: boolean;
}

interface AppleDeviceLocation {
  address?: string | null;
  shortAddress?: string | null;
  horizontalAccuracy: number | null;
  timestamp: number | null;
  isOld: boolean;
}

interface AppleDeviceItem {
  id: string;
  name: string;
  displayName: string;
  model: string;
  category: string;
  online: boolean;
  deviceStatus?: string;
  deviceStatusLabel?: string;
  batteryPercent: number | null;
  batteryStatus?: string;
  batteryStatusLabel: string;
  batteryIsCached?: boolean;
  lowPowerMode: boolean;
  isLocating?: boolean;
  soundCapable?: boolean;
  isFamily?: boolean;
  location: AppleDeviceLocation | null;
  place: ApplePlaceMatch | null;
}

interface ApplePluginConfig {
  region: 'cn' | 'global';
  includeFamily?: boolean;
  cacheTtlSec: number;
  minRefreshIntervalSec: number;
  minBatteryPct: number;
  watchDevices: string[];
  customAliases: Record<string, string>;
  places: Record<string, { lat: number; lng: number; radiusMeters: number }>;
}

interface ApplePluginStatusData {
  findMyState?: 'ready' | 'inactive' | 'recovering' | 'needs_login';
  lastFindMySuccessAt?: number | null;
  nextRetryAt?: number | null;
  lastError?: { stage?: string; status?: number; at: number };
  authState: 'unauthenticated' | 'pending_2fa' | 'authenticated' | 'expired';
  region: 'cn' | 'global';
  appleId: string;
  authenticatedAt: number | null;
  trustedPhones?: Array<{ id: number; numberWithDialCode: string; pushMode: string }>;
  fetchedAt?: number | null;
  cacheAgeSec?: number | null;
  fromCache?: boolean;
  devices?: AppleDeviceItem[];
  config?: ApplePluginConfig;
  geoConfigured?: boolean;
}

function fmtAliases(aliases?: Record<string, string>): string {
  if (!aliases) return '';
  return Object.entries(aliases).map(([k, v]) => `${k}=${v}`).join('\n');
}

function parseAliases(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    const eq = t.indexOf('=');
    if (eq > 0) {
      const k = t.slice(0, eq).trim();
      const v = t.slice(eq + 1).trim();
      if (k && v) out[k] = v;
    }
  }
  return out;
}

function fmtPlaces(places?: Record<string, { lat: number; lng: number; radiusMeters: number }>): string {
  if (!places) return '';
  return Object.entries(places)
    .map(([name, p]) => `${name}=${p.lat},${p.lng},${p.radiusMeters}`)
    .join('\n');
}

function parsePlaces(raw: string): Record<string, { lat: number; lng: number; radiusMeters: number }> {
  const out: Record<string, { lat: number; lng: number; radiusMeters: number }> = {};
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    const name = t.slice(0, eq).trim();
    const [latStr, lngStr, rStr] = t.slice(eq + 1).split(',').map(s => s.trim());
    const lat = Number(latStr);
    const lng = Number(lngStr);
    const radiusMeters = rStr ? Number(rStr) : 200;
    if (name && Number.isFinite(lat) && Number.isFinite(lng)) {
      out[name] = { lat, lng, radiusMeters: Number.isFinite(radiusMeters) && radiusMeters > 0 ? radiusMeters : 200 };
    }
  }
  return out;
}

function resolveCategoryIcon(category: string) {
  switch (category) {
    case 'ipad':
      return TabletIcon;
    case 'mac':
      return LaptopIcon;
    case 'watch':
      return WatchIcon;
    case 'airpods':
      return HeadphonesIcon;
    default:
      return SmartphoneIcon;
  }
}

function resolveDeviceBadge(dev: AppleDeviceItem): { label: string; variant: 'success' | 'warning' | 'secondary' } {
  if (dev.online) return { label: '在线', variant: 'success' };
  if (dev.deviceStatus === 'pending' && dev.isLocating) {
    return { label: '唤醒同步中', variant: 'warning' };
  }
  if (dev.deviceStatus === 'pending') {
    return { label: '待机', variant: 'warning' };
  }
  if (dev.deviceStatus === 'offline') {
    return { label: '离线休眠', variant: 'secondary' };
  }
  return { label: dev.deviceStatusLabel || '离线', variant: 'secondary' };
}

function resolveBatteryVisual(
  percent: number | null,
  status: string | undefined,
  statusLabel: string,
) {
  const charging = status === 'Charging' || status === 'Charged' || statusLabel.includes('充');
  const Icon = charging
    ? BatteryChargingIcon
    : percent === null
      ? BatteryIcon
      : percent < 20
        ? BatteryLowIcon
        : percent < 50
          ? BatteryMediumIcon
          : BatteryFullIcon;
  if (percent === null) {
    return { barClass: 'fill-muted-foreground/40', textClass: 'text-muted-foreground', Icon };
  }
  return { barClass: 'fill-emerald-500', textClass: 'text-emerald-600 dark:text-emerald-400', Icon };
}

let cachedAppleStatus: ApplePluginStatusData | null = null;

export default function AppleDevicesSurface() {
  const { authExpired, api, openSystemHub, refreshView } = useFriday();
  const [data, setData] = useState<ApplePluginStatusData | null>(() => cachedAppleStatus);
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);

  // Auth inputs
  const [appleId, setAppleId] = useState('');
  const [password, setPassword] = useState('');
  const [region, setRegion] = useState<'cn' | 'global'>('cn');
  const [twoFaCode, setTwoFaCode] = useState('');
  const [twoFaMode, setTwoFaMode] = useState<'trusted_device' | 'sms'>('trusted_device');

  // Config inputs with dirty guard
  const [cfgDirty, setCfgDirty] = useState(false);
  const [cfgIncludeFamily, setCfgIncludeFamily] = useState(false);
  const [cfgCacheTtl, setCfgCacheTtl] = useState('120');
  const [cfgCooldown, setCfgCooldown] = useState('60');
  const [cfgMinBattery, setCfgMinBattery] = useState('20');
  const [cfgWatch, setCfgWatch] = useState('');
  const [cfgAliases, setCfgAliases] = useState('');
  const [cfgPlaces, setCfgPlaces] = useState('');

  const [logoutConfirm, setLogoutConfirm] = useState(false);

  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const callApple = useCallback(
    async (action: string, args: Record<string, unknown> = {}) => {
      return api<{ ok: boolean; message: string; data?: ApplePluginStatusData }>('/api/plugin-run', {
        plugin: 'apple-devices',
        action,
        args,
      });
    },
    [api],
  );

  const applyData = useCallback(
    (d: ApplePluginStatusData, forceConfig = false) => {
      cachedAppleStatus = d;
      setData(d);
      if (!cfgDirty || forceConfig) {
        if (d.appleId && !d.appleId.includes('*')) setAppleId(prev => prev || d.appleId);
        setRegion(d.config?.region === 'global' ? 'global' : d.region === 'global' ? 'global' : 'cn');
        if (d.config) {
          setCfgIncludeFamily(Boolean(d.config.includeFamily));
          setCfgCacheTtl(String(d.config.cacheTtlSec ?? 120));
          setCfgCooldown(String(d.config.minRefreshIntervalSec ?? 60));
          setCfgMinBattery(String(d.config.minBatteryPct ?? 20));
          setCfgWatch((d.config.watchDevices ?? []).join(', '));
          setCfgAliases(fmtAliases(d.config.customAliases));
          setCfgPlaces(fmtPlaces(d.config.places));
        }
      }
    },
    [cfgDirty],
  );

  const loadStatus = useCallback(
    async (mode: 'auto' | 'cache' | 'refresh', preserveBanner = false) => {
      if (authExpired) return;
      const seq = ++seqRef.current;
      if (mode === 'auto') {
        if (!cachedAppleStatus) setBusy(true);
        try {
          const cacheRes = await callApple('status', { cacheOnly: true });
          if (!mountedRef.current || seq !== seqRef.current || authExpired) return;
          if (cacheRes.data) applyData(cacheRes.data);
          setBusy(false);

          const cached = cacheRes.data;
          const ttl = cached?.config?.cacheTtlSec ?? 120;
          const staleOrEmpty =
            cached?.authState === 'authenticated' && !cached?.nextRetryAt && cached?.findMyState !== 'needs_login'
            && (!(cached.devices?.length) || cached.cacheAgeSec === null || cached.cacheAgeSec === undefined || cached.cacheAgeSec > ttl);

          if (!staleOrEmpty) {
            if (!preserveBanner && !cacheRes.ok) {
              notify('err', cacheRes.message);
            }
            return;
          }

          setSyncing(true);
          try {
            const liveRes = await callApple('status', {});
            if (!mountedRef.current || seq !== seqRef.current || authExpired) return;
            if (liveRes.data) applyData(liveRes.data);
            if (!preserveBanner && !liveRes.ok) {
              notify('err', liveRes.message);
            }
          } finally {
            if (mountedRef.current && seq === seqRef.current) setSyncing(false);
          }
          return;
        } catch (err) {
          if (!mountedRef.current || seq !== seqRef.current) return;
          if (!preserveBanner) notify('err', `读取 Apple Find My 失败：${errorText(err)}`);
        } finally {
          if (mountedRef.current && seq === seqRef.current) setBusy(false);
        }
        return;
      }

      setBusy(true);
      try {
        const res =
          mode === 'refresh'
            ? await callApple('status', { refresh: true })
            : await callApple('status', { cacheOnly: true });
        if (!mountedRef.current || seq !== seqRef.current || authExpired) return;
        if (res.data) applyData(res.data);
        if (!preserveBanner && (mode === 'refresh' || !res.ok)) {
          notify(res.ok ? 'ok' : 'err', res.message);
        }
      } catch (err) {
        if (!mountedRef.current || seq !== seqRef.current) return;
        if (!preserveBanner) notify('err', `读取 Apple Find My 失败：${errorText(err)}`);
      } finally {
        if (mountedRef.current && seq === seqRef.current) setBusy(false);
      }
    },
    [applyData, authExpired, callApple],
  );

  useEffect(() => {
    void loadStatus('auto');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!appleId.trim() || !password) {
      notify('warn', '请输入 Apple ID 账号与主密码。');
      return;
    }
    const pwd = password;
    setPassword('');
    setBusy(true);
    notify('warn', '正在连接苹果认证服务器…', { id: 'apple-auth-login' });
    try {
      const res = await callApple('auth-login', { appleId: appleId.trim(), password: pwd, region });
      if (!mountedRef.current) return;
      if (res.data) applyData(res.data, true);
      if (res.ok) void refreshView();
      notify(
        res.ok ? (res.data?.authState === 'pending_2fa' ? 'warn' : 'ok') : 'err',
        res.message,
        { id: 'apple-auth-login' },
      );
    } catch (err) {
      if (mountedRef.current) notify('err', `登录失败：${errorText(err)}`, { id: 'apple-auth-login' });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleVerify2fa = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = twoFaCode.trim();
    if (!/^\d{6}$/.test(code)) {
      notify('warn', '请输入 6 位数字双重认证验证码。');
      return;
    }
    setBusy(true);
    try {
      const res = await callApple('auth-verify', { code, mode: twoFaMode });
      if (!mountedRef.current) return;
      if (res.ok) setTwoFaCode('');
      if (res.data) applyData(res.data, true);
      if (res.ok) void refreshView();
      notify(res.ok ? 'ok' : 'err', res.message);
    } catch (err) {
      if (mountedRef.current) notify('err', `2FA 验证失败：${errorText(err)}`);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await callApple('config', {
        region,
        includeFamily: cfgIncludeFamily,
        cacheTtlSec: Number(cfgCacheTtl) || 120,
        minRefreshIntervalSec: Number(cfgCooldown) || 60,
        minBatteryPct: Number(cfgMinBattery) || 20,
        watchDevices: cfgWatch.split(/[,，\n]/).map(s => s.trim()).filter(Boolean),
        customAliases: parseAliases(cfgAliases),
        places: parsePlaces(cfgPlaces),
      });
      if (!mountedRef.current) return;
      if (res.ok) setCfgDirty(false);
      notify(res.ok ? 'ok' : 'err', res.message);
      await loadStatus('cache', true);
    } catch (err) {
      if (mountedRef.current) notify('err', `保存配置失败：${errorText(err)}`);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  useEffect(() => {
    if (data?.findMyState !== 'recovering' || busy) return;
    const timer = window.setInterval(() => void loadStatus('cache', true), 30_000);
    return () => window.clearInterval(timer);
  }, [busy, data?.findMyState, loadStatus]);

  const authBadge =
    data?.authState === 'authenticated'
      ? { label: `已登录 · ${data.appleId || ''}`, variant: 'success' as const }
      : data?.authState === 'pending_2fa'
        ? { label: '等待双重认证 (2FA)', variant: 'warning' as const }
        : data?.authState === 'expired'
          ? { label: '会话已过期', variant: 'error' as const }
          : { label: '未登录 Apple ID', variant: 'secondary' as const };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2 max-lg:flex-wrap">
        <div className="flex min-w-0 flex-1 items-center gap-2 max-lg:flex-wrap">
          <SmartphoneIcon className="size-4 shrink-0 text-primary" />
          <h3 className="min-w-0 truncate text-sm font-semibold" title="苹果生态 · Find My 设备定位与电控">苹果生态 · Find My 设备定位与电控</h3>
          <Badge size="sm" variant={authBadge.variant} className="whitespace-nowrap">{authBadge.label}</Badge>
          {data?.findMyState === 'recovering' && <Badge size="sm" variant="warning" className="whitespace-nowrap">查找服务恢复中</Badge>}
          {data?.findMyState === 'needs_login' && <Badge size="sm" variant="error" className="whitespace-nowrap">查找服务需重新授权</Badge>}
        </div>
        <div className="flex shrink-0 items-center gap-1.5 max-lg:flex-wrap">
          <Button size="xs" variant="outline" onClick={() => openSystemHub('services')}>
            <MapPinIcon className="size-3.5" />
            <span>高德坐标设置 ({data?.geoConfigured ? '已配' : '未配'})</span>
          </Button>
          <Button size="xs" variant="outline" disabled={busy || authExpired} onClick={() => void loadStatus('cache')}>
            仅查缓存
          </Button>
          <Button size="xs" disabled={busy || authExpired} onClick={() => void loadStatus('refresh')}>
            <RefreshCwIcon className={syncing || busy ? 'size-3.5 animate-spin' : 'size-3.5'} />
            <span>{syncing ? '同步中…' : '实时拉取设备'}</span>
          </Button>
          {data?.authState === 'authenticated' && (
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => setLogoutConfirm(true)}>
              <LogOutIcon className="size-3.5 text-destructive" />
              <span>退出登录</span>
            </Button>
          )}
        </div>
      </div>

      {data && (data.lastFindMySuccessAt || data.lastError) && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {data.lastFindMySuccessAt && <span>查找上次成功同步 {timestamp(data.lastFindMySuccessAt)}</span>}
          {data.lastError && <span>上次失败 {data.lastError.stage ?? '网络请求'} {data.lastError.status && `HTTP ${data.lastError.status}`}</span>}
          {data.nextRetryAt && <span>计划重试 {timestamp(data.nextRetryAt)}，当前显示缓存</span>}
        </div>
      )}

      {(data?.authState !== 'authenticated' || data.findMyState === 'needs_login') && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-1.5 text-sm">
              <ShieldAlertIcon className="size-4 text-warning" />
              <span>Apple ID 会话认证</span>
            </CardTitle>
            <CardDescription className="text-xs">支持国区 / 国际区 Apple ID 登录、受信任设备弹窗或短信双重认证</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <form onSubmit={e => void handleLogin(e)} className="grid gap-2 sm:grid-cols-4 items-end">
              <div className="space-y-1">
                <Label className="text-xs">Apple ID</Label>
                <Input size="sm" value={appleId} onChange={e => setAppleId(e.target.value)} placeholder="name@icloud.com" />
              </div>
              <div className="space-y-1">
                <Label className="text-xs">密码</Label>
                <Input size="sm" type="password" value={password} onChange={e => setPassword(e.target.value)} placeholder="仅内存校验不落盘" />
              </div>
              <div className="space-y-1">
                <Label className="text-xs">区服</Label>
                <SelectField
                  value={region}
                  onValueChange={choice => setRegion(choice === 'global' ? 'global' : 'cn')}
                  className="w-full"
                >
                  <SelectItem value="cn">中国内地 (icloud.com.cn)</SelectItem>
                  <SelectItem value="global">国际区 (icloud.com)</SelectItem>
                </SelectField>
              </div>
              <Button type="submit" size="sm" disabled={busy}>登录连接</Button>
            </form>

            {data?.authState === 'pending_2fa' && (
              <form onSubmit={e => void handleVerify2fa(e)} className="flex flex-wrap items-end gap-2 border-t pt-3">
                <div className="space-y-1">
                  <Label className="text-xs">6 位验证码</Label>
                  <Input size="sm" className="w-32 font-mono" maxLength={6} value={twoFaCode} onChange={e => setTwoFaCode(e.target.value)} placeholder="123456" />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">校验模式</Label>
                  <SelectField
                    value={twoFaMode}
                    onValueChange={choice => setTwoFaMode(choice === 'sms' ? 'sms' : 'trusted_device')}
                  >
                    <SelectItem value="trusted_device">受信任设备弹窗</SelectItem>
                    <SelectItem value="sms">手机短信验证码</SelectItem>
                  </SelectField>
                </div>
                <Button type="submit" size="sm" disabled={busy}>核验 2FA</Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      const res = await callApple('auth-sms', {});
                      if (res.data) applyData(res.data);
                      if (res.ok) setTwoFaMode('sms');
                      notify(res.ok ? 'ok' : 'err', res.message);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  请求发送短信
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      const res = await callApple('auth-verify', { bypass2fa: true });
                      if (res.data) applyData(res.data, true);
                      if (res.ok) void refreshView();
                      notify(res.ok ? 'ok' : 'err', res.message);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  尝试免码直通
                </Button>
              </form>
            )}
          </CardContent>
        </Card>
      )}

      {/* Device Grid */}
      <div className="grid gap-2 sm:grid-cols-2">
        {!(data?.devices?.length) ? (
          <Card className="sm:col-span-2">
            <CardContent className="py-6 text-center text-xs text-muted-foreground">
              {data?.authState === 'authenticated' ? '暂无 Find My 设备记录，点击上方「实时拉取设备」刷新。' : '完成上方 Apple ID 登录后可查看设备电量、实时位置与响铃控制。'}
            </CardContent>
          </Card>
        ) : (
          data.devices.map(dev => {
            const CategoryIcon = resolveCategoryIcon(dev.category);
            const devBadge = resolveDeviceBadge(dev);
            const clampedPct = typeof dev.batteryPercent === 'number'
              ? Math.max(0, Math.min(100, Math.round(dev.batteryPercent)))
              : null;
            const bat = resolveBatteryVisual(clampedPct, dev.batteryStatus, dev.batteryStatusLabel || '');
            const BatteryStateIcon = bat.Icon;
            const batDesc = clampedPct !== null
              ? `${dev.batteryStatusLabel || '电量'}${dev.batteryIsCached ? '（休眠前记录）' : ''}`
              : '暂无电量上报（休眠或关机）';

            return (
              <Card key={dev.id} className="flex flex-col">
                <CardHeader className="pb-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <CategoryIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      <CardTitle className="text-xs font-semibold truncate">{dev.name}</CardTitle>
                      {dev.isFamily && <Badge size="sm" variant="secondary" className="shrink-0">家人</Badge>}
                      {dev.lowPowerMode && <Badge size="sm" variant="warning" className="shrink-0">低电量</Badge>}
                    </div>
                    <Badge size="sm" variant={devBadge.variant} className="shrink-0">
                      {devBadge.label}
                    </Badge>
                  </div>
                  <CardDescription className="text-[11px] truncate">
                    {dev.displayName || dev.model}
                  </CardDescription>
                </CardHeader>

                <CardContent className="flex flex-1 flex-col gap-2.5 text-xs">
                  {/* Battery progress bar */}
                  <div className="space-y-1.5 rounded-lg border bg-muted/20 px-2.5 py-2">
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                        <BatteryStateIcon className={`size-3.5 shrink-0 ${bat.textClass}`} />
                        <span className="truncate">{batDesc}</span>
                      </span>
                      <span className={`shrink-0 font-mono font-semibold tabular-nums ${bat.textClass}`}>
                        {clampedPct !== null ? `${clampedPct}%` : '--'}
                      </span>
                    </div>
                    <div
                      role="progressbar"
                      aria-label={`${dev.name} 电量`}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={clampedPct ?? undefined}
                      className="h-2 w-full overflow-hidden rounded-full bg-input"
                    >
                      <svg viewBox="0 0 200 8" preserveAspectRatio="none" className="block size-full" aria-hidden="true">
                        {clampedPct !== null && (
                          <rect
                            x="0"
                            y="0"
                            width={Math.max(clampedPct > 0 ? 4 : 0, Math.round((clampedPct / 100) * 200))}
                            height="8"
                            className={bat.barClass}
                          />
                        )}
                      </svg>
                    </div>
                  </div>

                  <div className="text-muted-foreground leading-relaxed">
                    {dev.place ? (
                      <Badge variant={dev.place.inside ? 'success' : 'outline'} className="me-1.5">
                        {dev.place.inside ? `位于 ${dev.place.name}` : `距 ${dev.place.name} ${Math.round(dev.place.distanceMeters)}m`}
                      </Badge>
                    ) : null}
                    <span className="break-words">{dev.location?.shortAddress || dev.location?.address || '暂无定位坐标'}</span>
                    {dev.location?.timestamp ? <span className="ms-1 font-mono text-[10px]">({timestamp(dev.location.timestamp)})</span> : null}
                  </div>

                  {dev.soundCapable && (
                    <div className="mt-auto flex justify-end pt-0.5">
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          try {
                            const res = await callApple('play-sound', { device: dev.id });
                            notify(res.ok ? 'ok' : 'err', res.message || `已向 ${dev.name} 发送响铃指令`);
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        <BellRingIcon className="size-3.5" />
                        <span>播放查找提示音</span>
                      </Button>
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })
        )}
      </div>

      {/* Config Form */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">定位策略与地理围栏配置</CardTitle>
        </CardHeader>
        <CardContent>
          <form onSubmit={e => void handleSaveConfig(e)} className="grid gap-2 sm:grid-cols-3 text-xs">
            <div className="space-y-1">
              <Label className="text-xs">缓存 TTL (秒)</Label>
              <Input size="sm" type="number" value={cfgCacheTtl} onChange={e => { setCfgDirty(true); setCfgCacheTtl(e.target.value); }} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">最小拉取冷却 (秒)</Label>
              <Input size="sm" type="number" value={cfgCooldown} onChange={e => { setCfgDirty(true); setCfgCooldown(e.target.value); }} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">低电量告警阈值 (%)</Label>
              <Input size="sm" type="number" value={cfgMinBattery} onChange={e => { setCfgDirty(true); setCfgMinBattery(e.target.value); }} />
            </div>
            <div className="space-y-1 sm:col-span-3">
              <Label className="text-xs">重点关注设备（逗号分隔）</Label>
              <Input size="sm" value={cfgWatch} onChange={e => { setCfgDirty(true); setCfgWatch(e.target.value); }} />
            </div>
            <div className="space-y-1 sm:col-span-3">
              <Label className="text-xs">设备别名（每行 别名=原设备名）</Label>
              <Textarea size="sm" rows={2} value={cfgAliases} onChange={e => { setCfgDirty(true); setCfgAliases(e.target.value); }} />
            </div>
            <div className="space-y-1 sm:col-span-3">
              <Label className="text-xs">地理围栏地点（每行 名称=lat,lng,radiusMeters）</Label>
              <Textarea size="sm" rows={2} value={cfgPlaces} onChange={e => { setCfgDirty(true); setCfgPlaces(e.target.value); }} />
            </div>
            <div className="sm:col-span-3 flex flex-wrap items-center justify-between gap-2 pt-1">
              <label className="flex items-center gap-1.5 cursor-pointer">
                <Checkbox checked={cfgIncludeFamily} onCheckedChange={v => { setCfgDirty(true); setCfgIncludeFamily(Boolean(v)); }} />
                <span>包含「家庭共享」成员设备</span>
              </label>
              <Button type="submit" size="sm" disabled={busy}>保存配置</Button>
            </div>
          </form>
        </CardContent>
      </Card>

      <ConfirmActionDialog
        open={logoutConfirm}
        onOpenChange={setLogoutConfirm}
        title="退出 Apple ID 会话"
        description="确定退出当前 Apple ID 会话并清除本机缓存的查找认证状态吗？"
        confirmLabel="确认退出"
        busy={busy}
        onConfirm={async () => {
          setLogoutConfirm(false);
          setBusy(true);
          try {
            const res = await callApple('logout', {});
            if (res.ok) void refreshView();
            notify(res.ok ? 'ok' : 'err', res.message);
            await loadStatus('cache', true);
          } finally {
            setBusy(false);
          }
        }}
      />
    </div>
  );
}
