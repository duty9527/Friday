import { SelectField, SelectItem } from '@/components/ui/select-field';
import {
  buildRecordingSrc,
  clipKey,
  formatClipClockRange,
  isStandbySlotReady,
  locateRecording,
  playbackClock,
  playbackPeriods,
  type PlaybackSlot,
  resolveAdjacentPlaybackClip,
  resolveEffectiveClipTime,
  resolveSlotSelection,
  shouldPreloadNextClip,
  startSecond,
} from '@friday/web/shared/camera-playback.js';
import { CameraInspectDialog, type InspectRecordingItem } from './CameraInspectDialog';
import { hasOpenAuthCookie, OPEN_AUTH_SENTINEL_TOKEN } from '@friday/web/shared/auth-http.js';
import { errorText } from '@friday/web/shared/format.js';
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  BookmarkCheckIcon,
  BookmarkIcon,
  CalendarDaysIcon,
  CameraIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ClockIcon,
  DownloadIcon,
  EyeOffIcon,
  FilmIcon,
  HardDriveIcon,
  LightbulbIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RadioIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  ScanEyeIcon,
  ShieldCheckIcon,
  SmileIcon,
  SparklesIcon,
  SquareIcon,
  Trash2Icon,
  UploadIcon,
  UserCheckIcon,
  VideoIcon,
  WifiIcon,
} from 'lucide-react';
import { type ChangeEvent, type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmActionDialog } from '@/components/shared/ConfirmActionDialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { useFriday } from '@/lib/friday-store';
import { notify } from '@/lib/notify';

interface CameraItemView {
  id: string;
  name: string;
  host: string;
  rtspPort: number;
  onvifPort: number;
  username: string;
  hasPassword: boolean;
  mainPath: string;
  subPath: string;
  enabled: boolean;
  record: boolean;
}

interface RecordingItemView {
  cameraId: string;
  bucket: 'raw' | 'saved';
  relPath: string;
  date: string;
  filename: string;
  sizeBytes: number;
  mtimeMs: number;
  recordingActive: boolean;
  durationSec?: number;
  personLabel?: 'person' | 'empty' | 'unknown';
  personScore?: number | null;
  personCount?: number | null;
  classifiedAt?: number | null;
  classifySource?: string | null;
  marked?: boolean;
  markedAt?: number | null;
  playUrl: string;
  downloadUrl: string;
}

interface PresetItemView {
  token: string;
  name: string;
  x: number | null;
  y: number | null;
}

interface CameraFeaturesView {
  privacy: boolean | null;
  autoTrack: boolean | null;
  autoTrackPeopleOnly: boolean | null;
  trackMode?: string | null;
  backTimeSec?: number | null;
  led: boolean | null;
  timingReboot: {
    enabled: boolean;
    day: string;
    time: string;
  } | null;
  wideDynamic: boolean | null;
  noiseReduce3d: boolean | null;
  ldc: boolean | null;
  nightVisionMode?: string | null;
}

interface GreeterRefView {
  filename: string;
  sizeBytes: number;
  mtimeMs: number;
  thumbUrl: string;
  faceDetected?: boolean;
  faceScore?: number;
  faceWidth?: number;
  faceHeight?: number;
}

interface GreeterPersonView {
  id: string;
  name: string;
  role: 'owner' | 'member';
  enabled: boolean;
  presenceHosts?: string[];
  refs: GreeterRefView[];
  greetedToday: boolean;
  lastSeenAt: number | null;
  lastSeenAtLocal?: string | null;
  lastGreetedAt: number | null;
  lastGreetedAtLocal?: string | null;
  lastGreetedDate: string;
  armed: boolean;
  presenceState?: 'online' | 'offline' | 'unknown';
  lastOnlineAt?: number | null;
  lastOnlineAtLocal?: string | null;
  offlineSinceAt?: number | null;
  offlineSinceAtLocal?: string | null;
}

interface LanNeighborView {
  ip: string;
  mac: string;
  state: string;
  dev: string;
}

interface PrivacyGuardView {
  config: {
    enabled: boolean;
    threshold: number;
    allowMaleShirtless: boolean;
    failClosed: boolean;
  };
  modelReady: boolean;
  modelSizeBytes: number;
  blockCount: number;
  lastCheckedAt: number | null;
  lastCheckedAtLocal?: string | null;
  lastBlockedAt: number | null;
  lastBlockedAtLocal?: string | null;
  lastBlockedLabels: string[];
  lastLatencyMs: number;
}

interface PersonClassifierView {
  config: {
    enabled: boolean;
    threshold: number;
    deleteEmpty: boolean;
    motionDiffThreshold: number;
    liveSampleIntervalSec: number;
    fallbackYoloIntervalSec: number;
    backfillEnabled: boolean;
    backfillSampleIntervalSec: number;
  };
  modelReady: boolean;
  modelSizeBytes: number;
  classifiedPersonCount: number;
  classifiedEmptyCount: number;
  deletedEmptyCount: number;
  freedEmptyBytes: number;
  lastRunAt: number | null;
  lastRunAtLocal?: string | null;
  lastLatencyMs: number;
  lastResult?: {
    relPath: string;
    cameraId: string;
    label: 'person' | 'empty' | 'unknown';
    maxScore: number;
    personCount: number;
    deleted: boolean;
    source: string;
    at: number;
  } | null;
  personCount: number;
  emptyCount: number;
  unclassifiedCount: number;
  personBytes: number;
  emptyBytes: number;
  unclassifiedBytes: number;
}

interface GreeterView {
  localOnly?: boolean;
  faceModels?: {
    modelId: string;
    ready: boolean;
    detReady: boolean;
    recReady: boolean;
    detSizeBytes: number;
    recSizeBytes: number;
    totalSizeBytes: number;
  };
  config: {
    enabled: boolean;
    cameraId: string;
    quietStart: string;
    quietEnd: string;
    awayResetMinutes: number;
    verifyCooldownSec: number;
    minConfidence: number;
    minSimilarity?: number;
    xiaoaiEnabled: boolean;
    cs80Enabled: boolean;
  };
  lastMotionAt: number | null;
  lastCheckAt: number | null;
  lastEvent: {
    at?: number;
    mode?: string;
    trigger?: string;
    localOnly?: boolean;
    privacyBlocked?: boolean;
    reason?: string;
    blockedLabels?: string[];
    recognitionModel?: string;
    greetingModel?: string | null;
    sceneTag?: string;
    faceCount?: number;
    latencyMs?: number;
    scores?: Record<string, number>;
    matched?: Array<{ id: string; confidence: number; similarity?: number; sceneNote?: string }>;
    greeting?: string;
  } | null;
  eligibleNow: Array<{ id: string; name: string; reason: string }>;
  people: GreeterPersonView[];
}

interface StorageAlertView {
  config: {
    enabled: boolean;
    deliveryChannel?: 'wechat_first' | 'telegram_only' | 'both';
    warnFreeBufferGb: number;
    criticalFreeBufferGb: number;
    protectedQuotaWarnPct: number;
    protectedQuotaCriticalPct: number;
    minRollingBufferWarnGb: number;
    minRollingBufferCriticalGb: number;
    repeatCooldownMinutes: number;
    recorderStaleSeconds: number;
    notifyRecovery: boolean;
  };
  health: {
    level: 'ok' | 'warn' | 'critical';
    issues: Array<{ code: string; severity: 'warn' | 'critical'; summary: string }>;
    metrics: {
      fsFreeGb: number | null;
      minFreeGb: number;
      warnFreeGb: number;
      criticalFreeGb: number;
      totalGb: number;
      maxStorageGb: number;
      markedCount: number;
      savedCount: number;
      protectedGb: number;
      protectedPct: number;
      rollingHeadroomGb: number;
      storagePaused: boolean;
      recorderRunning: boolean | null;
      recorderAgeSec: number | null;
    };
  };
  state: {
    level: 'ok' | 'warn' | 'critical';
    lastAlertAt: number;
    lastCheckedAt: number;
    lastRecoveryAt: number;
    alertCount: number;
    lastSummary: string;
  };
}

interface CameraDashboardPayload {
  updatedAt?: number;
  config: {
    preserveRecordings?: boolean;
    storageDir: string;
    maxStorageGb: number;
    minFreeGb: number;
    segmentSeconds: number;
    go2rtcUrl: string;
    visionModel: string;
    defaultCameraId: string;
    cameras: CameraItemView[];
  };
  selectedCamera: CameraItemView | null;
  online: boolean | null;
  onvifInfo?: {
    manufacturer?: string;
    model?: string;
    firmwareVersion?: string;
    serialNumber?: string;
    hardwareId?: string;
  } | null;
  onvifTime?: {
    dateTimeType?: string;
    timeZone?: string;
    utcIso?: string | null;
  } | null;
  presets?: PresetItemView[];
  features?: CameraFeaturesView | null;
  privacyGuard?: PrivacyGuardView | null;
  personClassifier?: PersonClassifierView | null;
  greeter?: GreeterView | null;
  storageAlert?: StorageAlertView | null;
  go2rtc: {
    running: boolean;
    streamCount: number;
    streams: string[];
  };
  recorder: {
    storagePaused?: boolean;
    running?: boolean;
    updatedAt?: number;
    lastNtpSyncAt?: number | null;
    cameras?: Record<string, { active?: boolean; source?: string; restartCount?: number; lastError?: string | null }>;
    personClassifier?: {
      enabled?: boolean;
      modelReady?: boolean;
      pendingBackfillCount?: number;
      scanningRelPath?: string | null;
      lastClassifiedAt?: number | null;
      lastScanError?: string | null;
    } | null;
  } | null;
  storage: {
    storageDir: string;
    rawBytes: number;
    savedBytes: number;
    totalBytes: number;
    maxBytes: number;
    estimatedDays?: number | null;
    maxStorageGb: number;
    minFreeGb: number;
    fsFreeBytes: number | null;
    fsTotalBytes: number | null;
    rawCount: number;
    savedCount: number;
    personCount?: number;
    emptyCount?: number;
    unclassifiedCount?: number;
    personBytes?: number;
    emptyBytes?: number;
    unclassifiedBytes?: number;
  };
  streamUrls: {
    liveSubUrl: string;
    liveMainUrl: string;
    snapshotUrl: string;
  } | null;
  recordings: {
    dates: string[];
    raw: RecordingItemView[];
    saved: RecordingItemView[];
  };
}

function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '--';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function formatTime(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '--';
  return new Date(ms).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function parseSegmentStartMinutes(filename: string): number | null {
  const m = /^(\d{2})-(\d{2})-(\d{2})\.mp4$/.exec(filename);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const ss = Number(m[3]);
  if (hh > 23 || mm > 59 || ss > 59) return null;
  return hh * 60 + mm + ss / 60;
}

function formatClockMin(totalMin: number): string {
  const clamped = Math.max(0, Math.min(1440, Math.round(totalMin)));
  const hh = Math.floor(clamped / 60);
  const mm = clamped % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function formatSegmentRange(
  item: RecordingItemView,
  segmentSeconds: number,
): { title: string; subtitle: string } {
  if (item.bucket === 'raw') {
    const startMin = parseSegmentStartMinutes(item.filename);
    if (startMin !== null) {
      const startClock = formatClockMin(Math.floor(startMin));
      const endMin = Math.floor(startMin) + Math.max(1, Math.round((item.durationSec ?? segmentSeconds) / 60));
      const title = item.recordingActive
        ? `${startClock} – 现在`
        : `${startClock} – ${formatClockMin(endMin)}`;
      return {
        title,
        subtitle: `${item.date.slice(5)} · ${formatBytes(item.sizeBytes)}`,
      };
    }
    return {
      title: item.filename,
      subtitle: `${item.date.slice(5)} · ${formatBytes(item.sizeBytes)}`,
    };
  }
  const savedMatch = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-(.+))?\.mp4$/.exec(item.filename);
  if (savedMatch) {
    const [, , mo, d, hh, mi, ss, label] = savedMatch;
    return {
      title: label ? `${label} (${hh}:${mi})` : `${mo}-${d} ${hh}:${mi}:${ss}`,
      subtitle: `${item.date.slice(5)} · ${formatBytes(item.sizeBytes)}`,
    };
  }
  return {
    title: item.filename,
    subtitle: `${item.date} · ${formatBytes(item.sizeBytes)}`,
  };
}

function formatRecordingDate(dateStr: string): string {
  const now = new Date();
  const toKey = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const today = toKey(now);
  const yesterday = toKey(new Date(now.getTime() - 86_400_000));
  if (dateStr === today) return `今天 ${dateStr.slice(5)}`;
  if (dateStr === yesterday) return `昨天 ${dateStr.slice(5)}`;
  const date = new Date(dateStr + 'T12:00:00');
  const day = date.getFullYear() === now.getFullYear() ? dateStr.slice(5) : dateStr;
  return `${day} 周${'日一二三四五六'[date.getDay()]}`;
}

export default function CameraSurface() {
  const { api, token } = useFriday();

  const [tab, setTab] = useState<'live' | 'recordings' | 'greeter' | 'config'>('live');
  const [data, setData] = useState<CameraDashboardPayload | null>(null);
  const [selectedCamId, setSelectedCamId] = useState('');
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState('');

  // Live view state
  const [liveMode, setLiveMode] = useState<'sub' | 'main' | 'snapshot'>('sub');
  const [liveStatus, setLiveStatus] = useState<'connecting' | 'playing' | 'error'>('connecting');
  const [snapNonce, setSnapNonce] = useState(0);
  const [liveNonce, setLiveNonce] = useState(0);

  // AI vision analysis state
  const [analyzePrompt, setAnalyzePrompt] = useState('');
  const [analysisResult, setAnalysisResult] = useState<{ text: string; model?: string; at?: number } | null>(null);

  // PTZ presets state
  const [presetName, setPresetName] = useState('');

  // Recordings state
  const [recBucket, setRecBucket] = useState<'raw' | 'saved'>('raw');
  const requestId = useRef(0);
  const seekOffset = useRef(0);
  const logicalClipTimeRef = useRef(0);
  const pendingSeekRef = useRef<number | null>(null);
  const previewRef = useRef<number | null>(null);
  const playOnReady = useRef(true);
  const playbackArea = useRef<HTMLDivElement>(null);
  const [jumpTime, setJumpTime] = useState('');
  const [recDate, setRecDate] = useState('');
  const [recItems, setRecItems] = useState<RecordingItemView[]>([]);
  const recItemsRef = useRef(recItems);
  recItemsRef.current = recItems;
  const [activeRec, setActiveRec] = useState<RecordingItemView | null>(null);
  const activeRecRef = useRef(activeRec);
  activeRecRef.current = activeRec;
  const [recStatus, setRecStatus] = useState<'loading' | 'playing' | 'error'>('loading');
  const [playbackRate, setPlaybackRate] = useState<0.5 | 1 | 2 | 4>(1);
  const [elapsed, setElapsed] = useState(0);
  const [preview, setPreview] = useState<number | null>(null);
  const [savedDuration, setSavedDuration] = useState(0);
  const [paused, setPaused] = useState(true);
  const [muted, setMuted] = useState(false);
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const playerPanel = useRef<HTMLDivElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [showControls, setShowControls] = useState(false);
  const [fitFrame, setFitFrame] = useState(false);
  const hideControlsTimer = useRef<number | undefined>(undefined);

  const revealControls = useCallback(() => {
    if (!fullscreen) return;
    setShowControls(true);
    window.clearTimeout(hideControlsTimer.current);
    hideControlsTimer.current = window.setTimeout(() => setShowControls(false), 2500);
  }, [fullscreen]);

  useEffect(() => {
    const syncFullscreen = () => {
      const active = !!playerPanel.current && document.fullscreenElement === playerPanel.current;
      setFullscreen(active);
      setShowControls(false);
      window.clearTimeout(hideControlsTimer.current);
    };
    document.addEventListener('fullscreenchange', syncFullscreen);
    return () => {
      document.removeEventListener('fullscreenchange', syncFullscreen);
      window.clearTimeout(hideControlsTimer.current);
    };
  }, []);
  const [rawDeletion, setRawDeletion] = useState<{ files: RecordingItemView[]; description: string } | null>(null);
  const [pruneDayTarget, setPruneDayTarget] = useState<{
    cameraId: string;
    date: string;
    description: string;
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<RecordingItemView | null>(null);
  const [inspectOpen, setInspectOpen] = useState(false);
  const inspectOpenRef = useRef(inspectOpen);
  inspectOpenRef.current = inspectOpen;
  const slotVideoRefs = useRef<[HTMLVideoElement | null, HTMLVideoElement | null]>([null, null]);
  const [activeSlot, setActiveSlot] = useState<0 | 1>(0);
  const activeSlotRef = useRef<0 | 1>(0);
  const [videoSlots, setVideoSlots] = useState<[PlaybackSlot<RecordingItemView>, PlaybackSlot<RecordingItemView>]>([
    { clip: null, src: '', nonce: 0 },
    { clip: null, src: '', nonce: 0 },
  ]);
  const videoSlotsRef = useRef(videoSlots);
  const slotLoadedSrcRef = useRef<[string, string]>(['', '']);
  const standbyFailedRef = useRef(false);
  const nonceRef = useRef(1);
  const markingRelPathsRef = useRef<Set<string>>(new Set());

  // Config editor state
  const [cfgStorageDir, setCfgStorageDir] = useState('/mnt/data/camera');
  const [cfgMaxGb, setCfgMaxGb] = useState('75');
  const [cfgMinFreeGb, setCfgMinFreeGb] = useState('10');
  const [cfgSegMin, setCfgSegMin] = useState('1');
  const [cfgVisionModel, setCfgVisionModel] = useState('gemini-helium');
  const [cfgPreserveRecordings, setCfgPreserveRecordings] = useState(false);
  const [camFormId, setCamFormId] = useState('living-room');
  const [camFormName, setCamFormName] = useState('客厅摄像头');
  const [camFormHost, setCamFormHost] = useState('');
  const [camFormRtspPort, setCamFormRtspPort] = useState('554');
  const [camFormOnvifPort, setCamFormOnvifPort] = useState('2020');
  const [camFormUser, setCamFormUser] = useState('admin');
  const [camFormPass, setCamFormPass] = useState('');
  const [camFormEnabled, setCamFormEnabled] = useState(true);
  const [camFormRecord, setCamFormRecord] = useState(true);

  // Device built-in features state (SLP)
  const [featPrivacy, setFeatPrivacy] = useState(false);
  const [featAutoTrack, setFeatAutoTrack] = useState(false);
  const [featLed, setFeatLed] = useState(true);
  const [featReboot, setFeatReboot] = useState(false);
  const [featWdr, setFeatWdr] = useState(false);
  const [feat3dNr, setFeat3dNr] = useState(false);
  const [featLdc, setFeatLdc] = useState(false);

  // Local privacy guard state (NudeNet 320n)
  const [pgEnabled, setPgEnabled] = useState(true);
  const [pgThreshold, setPgThreshold] = useState('0.5');
  const [pgAllowMaleShirtless, setPgAllowMaleShirtless] = useState(true);
  const [pgFailClosed, setPgFailClosed] = useState(true);

  // Local person classifier state (YOLOv8n)
  const [pcEnabled, setPcEnabled] = useState(true);
  const [pcThreshold, setPcThreshold] = useState('0.3');
  const [pcDeleteEmpty, setPcDeleteEmpty] = useState(true);
  const [pcBackfillEnabled, setPcBackfillEnabled] = useState(true);

  // Storage alert state
  const [saEnabled, setSaEnabled] = useState(true);
  const [saDeliveryChannel, setSaDeliveryChannel] = useState<'wechat_first' | 'telegram_only' | 'both'>('wechat_first');
  const [saNotifyRecovery, setSaNotifyRecovery] = useState(true);
  const [saWarnFreeBufGb, setSaWarnFreeBufGb] = useState('5');
  const [saCritFreeBufGb, setSaCritFreeBufGb] = useState('1.5');
  const [saProtWarnPct, setSaProtWarnPct] = useState('75');
  const [saProtCritPct, setSaProtCritPct] = useState('90');
  const [saCooldownMin, setSaCooldownMin] = useState('180');

  // Greeter state
  const [grEnabled, setGrEnabled] = useState(true);
  const [grQuietStart, setGrQuietStart] = useState('23:30');
  const [grQuietEnd, setGrQuietEnd] = useState('07:00');
  const [grAwayMin, setGrAwayMin] = useState('120');
  const [grMinSim, setGrMinSim] = useState('0.36');
  const [grXiaoai, setGrXiaoai] = useState(true);
  const [grCs80, setGrCs80] = useState(true);
  const [newPersonId, setNewPersonId] = useState('');
  const [newPersonName, setNewPersonName] = useState('');
  const [uploadPersonId, setUploadPersonId] = useState('');
  const [presenceDrafts, setPresenceDrafts] = useState<Record<string, string>>({});
  const [lanNeighbors, setLanNeighbors] = useState<LanNeighborView[]>([]);
  const [lanScanned, setLanScanned] = useState(false);
  const [activePresencePersonId, setActivePresencePersonId] = useState('');
  const uploadInputRef = useRef<HTMLInputElement | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const callCamera = useCallback(
    async <T,>(action: string, args: Record<string, unknown> = {}) => {
      return api<{ ok: boolean; message: string; data?: T }>('/api/plugin-run', {
        plugin: 'camera',
        action,
        args,
      });
    },
    [api],
  );

  const applyDashboard = useCallback(
    (d: CameraDashboardPayload, syncForm = false) => {
      setData(d);
      if (d.selectedCamera && !selectedCamId) {
        setSelectedCamId(d.selectedCamera.id);
      }
      if (syncForm) {
        setCfgStorageDir(d.config.storageDir || '/mnt/data/camera');
        setCfgMaxGb(String(d.config.maxStorageGb ?? 75));
        setCfgMinFreeGb(String(d.config.minFreeGb ?? 10));
        setCfgSegMin(String(Math.max(1, Math.round((d.config.segmentSeconds ?? 60) / 60))));
        setCfgVisionModel(d.config.visionModel || 'gemini-helium');
        setCfgPreserveRecordings(Boolean(d.config.preserveRecordings));
        if (d.selectedCamera) {
          setCamFormId(d.selectedCamera.id);
          setCamFormName(d.selectedCamera.name);
          setCamFormHost(d.selectedCamera.host);
          setCamFormRtspPort(String(d.selectedCamera.rtspPort));
          setCamFormOnvifPort(String(d.selectedCamera.onvifPort));
          setCamFormUser(d.selectedCamera.username);
          setCamFormPass('');
          setCamFormEnabled(d.selectedCamera.enabled);
          setCamFormRecord(d.selectedCamera.record);
        }
        if (d.features) {
          setFeatPrivacy(Boolean(d.features.privacy));
          setFeatAutoTrack(Boolean(d.features.autoTrack));
          setFeatLed(d.features.led !== false);
          setFeatReboot(Boolean(d.features.timingReboot?.enabled));
          setFeatWdr(Boolean(d.features.wideDynamic));
          setFeat3dNr(Boolean(d.features.noiseReduce3d));
          setFeatLdc(Boolean(d.features.ldc));
        }
        if (d.privacyGuard?.config) {
          setPgEnabled(Boolean(d.privacyGuard.config.enabled));
          setPgThreshold(String(d.privacyGuard.config.threshold ?? 0.5));
          setPgAllowMaleShirtless(Boolean(d.privacyGuard.config.allowMaleShirtless));
          setPgFailClosed(Boolean(d.privacyGuard.config.failClosed));
        }
        if (d.personClassifier?.config) {
          setPcEnabled(Boolean(d.personClassifier.config.enabled));
          setPcThreshold(String(d.personClassifier.config.threshold ?? 0.3));
          setPcDeleteEmpty(Boolean(d.personClassifier.config.deleteEmpty));
          setPcBackfillEnabled(Boolean(d.personClassifier.config.backfillEnabled));
        }
        if (d.storageAlert?.config) {
          setSaEnabled(Boolean(d.storageAlert.config.enabled));
          setSaDeliveryChannel(d.storageAlert.config.deliveryChannel ?? 'wechat_first');
          setSaNotifyRecovery(Boolean(d.storageAlert.config.notifyRecovery));
          setSaWarnFreeBufGb(String(d.storageAlert.config.warnFreeBufferGb ?? 5));
          setSaCritFreeBufGb(String(d.storageAlert.config.criticalFreeBufferGb ?? 1.5));
          setSaProtWarnPct(String(d.storageAlert.config.protectedQuotaWarnPct ?? 75));
          setSaProtCritPct(String(d.storageAlert.config.protectedQuotaCriticalPct ?? 90));
          setSaCooldownMin(String(d.storageAlert.config.repeatCooldownMinutes ?? 180));
        }
        if (d.greeter?.config) {
          setGrEnabled(Boolean(d.greeter.config.enabled));
          setGrQuietStart(d.greeter.config.quietStart || '23:30');
          setGrQuietEnd(d.greeter.config.quietEnd || '07:00');
          setGrAwayMin(String(d.greeter.config.awayResetMinutes ?? 120));
          setGrMinSim(String(d.greeter.config.minSimilarity ?? 0.36));
          setGrXiaoai(Boolean(d.greeter.config.xiaoaiEnabled));
          setGrCs80(Boolean(d.greeter.config.cs80Enabled));
        }
        if (d.greeter?.people) {
          const drafts: Record<string, string> = {};
          for (const person of d.greeter.people) {
            drafts[person.id] = (person.presenceHosts ?? []).join(', ');
          }
          setPresenceDrafts(drafts);
        }
      }
    },
    [selectedCamId],
  );

  const loadDashboard = useCallback(
    async (live = false, syncForm = false, camIdOverride?: string) => {
      const targetCam = camIdOverride ?? (selectedCamId || undefined);
      setBusyAction(live ? 'refresh-live' : 'refresh');
      try {
        const res = await callCamera<CameraDashboardPayload>('dashboard', {
          live,
          ...(targetCam ? { cameraId: targetCam } : {}),
        });
        if (!mountedRef.current) return;
        if (!res.ok || !res.data) {
          notify('err', res.message || '读取监控看板失败');
          return;
        }
        applyDashboard(res.data, syncForm);
        if (!recDate && res.data.recordings.dates.length > 0) {
          setRecDate(res.data.recordings.dates[0]!);
        }
      } catch (err) {
        if (mountedRef.current) notify('err', errorText(err));
      } finally {
        if (mountedRef.current) {
          setLoading(false);
          setBusyAction('');
        }
      }
    },
    [applyDashboard, callCamera, recBucket, recDate, selectedCamId],
  );

  useEffect(() => {
    void loadDashboard(false, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadRecordings = useCallback(
    async (bucket: 'raw' | 'saved', date: string, camId?: string) => {
      const targetCam = camId || selectedCamId || data?.selectedCamera?.id;
      if (!targetCam) return;
      const id = ++requestId.current;
      if (bucket !== recBucket || (bucket === 'raw' && date !== recDate)) {
        setRecItems([]);
        setActiveRec(null);
        setJumpTime('');
        seekOffset.current = 0;
        playOnReady.current = !inspectOpenRef.current;
      }
      setBusyAction('recordings');
      try {
        const res = await callCamera<{ items: RecordingItemView[]; dates: string[] }>('recordings', {
          cameraId: targetCam,
          bucket,
          ...(bucket === 'raw' ? (date ? { date } : { latestDay: true }) : {}),
          limit: 2000,
        });
        if (!mountedRef.current || id !== requestId.current) return;
        if (res.ok && res.data) {
          const items = res.data.items;
          if (bucket === 'raw' && !date) setRecDate(res.data.dates[0] ?? '');
          setRecItems(items);
          setData(prev => prev ? { ...prev, recordings: { ...prev.recordings, dates: res.data!.dates } } : prev);
          if (!activeRec || !items.some(i => i.relPath === activeRec.relPath && i.bucket === activeRec.bucket)) {
            playOnReady.current = !inspectOpenRef.current;
          }
          setActiveRec(prev => {
            if (prev && res.data!.items.some(i => i.relPath === prev.relPath && i.bucket === prev.bucket)) {
              const match = items.find(i => i.relPath === prev.relPath && i.bucket === prev.bucket)!;
              return prev.recordingActive ? match : { ...match, playUrl: prev.playUrl };
            }
            return playbackPeriods(items, data?.config.segmentSeconds ?? 60)[0]?.first ?? null;
          });
        } else {
          notify('err', res.message || '加载录像列表失败');
        }
      } catch (err) {
        if (mountedRef.current && id === requestId.current) notify('err', errorText(err));
      } finally {
        if (mountedRef.current && id === requestId.current) setBusyAction('');
      }
    },
    [callCamera, data?.selectedCamera?.id, selectedCamId, data?.config.segmentSeconds, recBucket, recDate, activeRec],
  );

  const recordingDates = data?.recordings.dates ?? [];
  const dateIndex = recordingDates.indexOf(recDate);
  const olderDate = recordingDates[dateIndex + 1];
  const newerDate = recordingDates[dateIndex - 1];
  const changeRecordingDate = (date: string | undefined) => {
    if (!date || date === recDate) return;
    setRecDate(date);
    void loadRecordings('raw', date);
  };

  const handleCameraSwitch = (id: string) => {
    requestId.current++;
    setSelectedCamId(id);
    setActiveRec(null);
    setRecItems([]);
    setRecDate('');
    if (tab === 'recordings') void loadRecordings(recBucket, '', id);
    void loadDashboard(false, true, id);
  };

  const handleTabChange = (next: 'live' | 'recordings' | 'greeter' | 'config') => {
    setTab(next);
    if (next === 'recordings') {
      void loadRecordings(recBucket, recDate);
    }
  };

  const handleSnapshot = async () => {
    const camId = data?.selectedCamera?.id;
    if (!camId) return;
    setBusyAction('snapshot');
    try {
      const res = await callCamera<{ stagedFileName?: string }>('snapshot', {
        cameraId: camId,
        quality: liveMode === 'sub' ? 'sub' : 'main',
        stageFile: true,
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      if (res.ok) {
        setLiveMode('snapshot');
        setSnapNonce(n => n + 1);
      }
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleAnalyze = async (e?: FormEvent) => {
    e?.preventDefault();
    const camId = data?.selectedCamera?.id;
    if (!camId) return;
    setBusyAction('analyze');
    try {
      const res = await callCamera<{ analysis?: string; model?: string; analyzedAt?: number }>('analyze', {
        cameraId: camId,
        prompt: analyzePrompt.trim() || undefined,
      });
      if (!mountedRef.current) return;
      if (res.ok && res.data?.analysis) {
        setAnalysisResult({
          text: res.data.analysis,
          model: res.data.model,
          at: res.data.analyzedAt,
        });
      } else {
        notify('err', res.message || 'AI 看图分析失败');
      }
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handlePtz = async (direction: 'left' | 'right' | 'up' | 'down' | 'stop') => {
    const camId = data?.selectedCamera?.id;
    if (!camId) return;
    setBusyAction(`ptz:${direction}`);
    try {
      const res = await callCamera('ptz', {
        cameraId: camId,
        direction,
        speed: 0.45,
        durationMs: 450,
      });
      if (!mountedRef.current) return;
      if (!res.ok) notify('err', res.message);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleGotoPreset = async (token: string) => {
    const camId = data?.selectedCamera?.id;
    if (!camId) return;
    setBusyAction(`preset:${token}`);
    try {
      const res = await callCamera('presets', { cameraId: camId, op: 'goto', presetToken: token });
      if (mountedRef.current) notify(res.ok ? 'ok' : 'err', res.message);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleSavePreset = async (e: FormEvent) => {
    e.preventDefault();
    const camId = data?.selectedCamera?.id;
    if (!camId || !presetName.trim()) return;
    setBusyAction('preset:save');
    try {
      const res = await callCamera('presets', {
        cameraId: camId,
        op: 'save',
        name: presetName.trim(),
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      if (res.ok) {
        setPresetName('');
        void loadDashboard(true, false);
      }
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleNtpSync = async () => {
    const camId = data?.selectedCamera?.id;
    if (!camId) return;
    setBusyAction('ntp-sync');
    try {
      const res = await callCamera('ntp-sync', { cameraId: camId });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      if (res.ok) void loadDashboard(false, false);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleArchive = async (item: RecordingItemView) => {
    setBusyAction(`archive:${item.relPath}`);
    try {
      const res = await callCamera('archive', {
        cameraId: item.cameraId,
        relPath: item.relPath,
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      if (res.ok) void loadDashboard(false, false);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleDeleteSaved = async () => {
    if (!deleteTarget) return;
    setBusyAction('delete-saved');
    try {
      const res = await callCamera('delete-saved', {
        cameraId: deleteTarget.cameraId,
        filename: deleteTarget.filename,
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      setDeleteTarget(null);
      if (res.ok) {
        await loadRecordings('saved', recDate);
        void loadDashboard(false, false);
      }
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleSaveGlobalConfig = async (e: FormEvent) => {
    e.preventDefault();
    setBusyAction('save-global');
    try {
      const res = await callCamera('config', {
        op: 'set',
        storageDir: cfgStorageDir.trim(),
        maxStorageGb: Number(cfgMaxGb) || 75,
        minFreeGb: Number(cfgMinFreeGb) || 10,
        segmentSeconds: (Number(cfgSegMin) || 1) * 60,
        visionModel: cfgVisionModel.trim() || 'gemini-helium',
        preserveRecordings: cfgPreserveRecordings,
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      if (res.ok) void loadDashboard(false, true);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleToggleAutoCleanup = async (enabled: boolean) => {
    const nextPreserve = !enabled;
    setBusyAction('toggle-auto-cleanup');
    try {
      const res = await callCamera('config', {
        op: 'set',
        preserveRecordings: nextPreserve,
      });
      if (!mountedRef.current) return;
      if (res.ok) {
        setCfgPreserveRecordings(nextPreserve);
        setData(prev => (
          prev
            ? { ...prev, config: { ...prev.config, preserveRecordings: nextPreserve } }
            : prev
        ));
        notify(
          'ok',
          enabled
            ? '已开启按配额自动清理（超额或余量不足时仅清理未标记片段）'
            : '已暂停按配额自动清理（仅磁盘余量不足时清理未标记片段）',
        );
        void loadDashboard(false, false);
      } else {
        notify('err', res.message || '切换自动清理失败');
      }
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleSaveCamera = async (e: FormEvent) => {
    e.preventDefault();
    setBusyAction('save-cam');
    try {
      const res = await callCamera('config', {
        op: 'upsert-camera',
        camera: {
          id: camFormId.trim().toLowerCase(),
          name: camFormName.trim(),
          host: camFormHost.trim(),
          rtspPort: Number(camFormRtspPort) || 554,
          onvifPort: Number(camFormOnvifPort) || 2020,
          username: camFormUser.trim() || 'admin',
          ...(camFormPass ? { password: camFormPass } : {}),
          enabled: camFormEnabled,
          record: camFormRecord,
        },
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      if (res.ok) {
        setCamFormPass('');
        void loadDashboard(true, true, camFormId.trim().toLowerCase());
      }
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleToggleFeature = async (key: 'privacy' | 'autoTrack' | 'led', nextVal: boolean) => {
    const camId = data?.selectedCamera?.id;
    if (!camId) return;
    setBusyAction(`feat:${key}`);
    try {
      const res = await callCamera<{ features?: CameraFeaturesView }>('features', {
        cameraId: camId,
        op: 'set',
        [key]: nextVal,
        ...(key === 'autoTrack' ? { autoTrackPeopleOnly: true } : {}),
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      if (res.data?.features) {
        const f = res.data.features;
        setData(prev => (prev ? { ...prev, features: f } : prev));
        setFeatPrivacy(Boolean(f.privacy));
        setFeatAutoTrack(Boolean(f.autoTrack));
        setFeatLed(f.led !== false);
      }
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleSaveFeatures = async (e: FormEvent) => {
    e.preventDefault();
    const camId = data?.selectedCamera?.id;
    if (!camId) return;
    setBusyAction('save-features');
    try {
      const res = await callCamera<{ features?: CameraFeaturesView }>('features', {
        cameraId: camId,
        op: 'set',
        privacy: featPrivacy,
        autoTrack: featAutoTrack,
        autoTrackPeopleOnly: true,
        led: featLed,
        timingReboot: featReboot,
        rebootDay: '7',
        rebootTime: '03:00:00',
        wideDynamic: featWdr,
        noiseReduce3d: feat3dNr,
        ldc: featLdc,
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      if (res.data?.features) {
        const f = res.data.features;
        setData(prev => (prev ? { ...prev, features: f } : prev));
        setFeatPrivacy(Boolean(f.privacy));
        setFeatAutoTrack(Boolean(f.autoTrack));
        setFeatLed(f.led !== false);
        setFeatReboot(Boolean(f.timingReboot?.enabled));
        setFeatWdr(Boolean(f.wideDynamic));
        setFeat3dNr(Boolean(f.noiseReduce3d));
        setFeatLdc(Boolean(f.ldc));
      }
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const applyPrivacyGuardPayload = (pg: PrivacyGuardView | undefined) => {
    if (!pg) return;
    setData(prev => (prev ? { ...prev, privacyGuard: pg } : prev));
    setPgEnabled(Boolean(pg.config.enabled));
    setPgThreshold(String(pg.config.threshold ?? 0.5));
    setPgAllowMaleShirtless(Boolean(pg.config.allowMaleShirtless));
    setPgFailClosed(Boolean(pg.config.failClosed));
  };

  const handleSavePrivacyGuard = async (e: FormEvent) => {
    e.preventDefault();
    setBusyAction('pg:config');
    try {
      const th = Number(pgThreshold);
      const res = await callCamera<{ privacyGuard?: PrivacyGuardView }>('privacy-guard', {
        op: 'config',
        enabled: pgEnabled,
        threshold: Number.isFinite(th) ? th : 0.5,
        allowMaleShirtless: pgAllowMaleShirtless,
        failClosed: pgFailClosed,
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      applyPrivacyGuardPayload(res.data?.privacyGuard);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleDownloadPrivacyModel = async () => {
    setBusyAction('pg:download');
    try {
      const res = await callCamera<{ privacyGuard?: PrivacyGuardView }>('privacy-guard', {
        op: 'download',
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      applyPrivacyGuardPayload(res.data?.privacyGuard);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleTestPrivacyGuard = async () => {
    const camId = data?.selectedCamera?.id;
    if (!camId) return;
    setBusyAction('pg:test');
    try {
      const res = await callCamera<{ privacyGuard?: PrivacyGuardView }>('privacy-guard', {
        op: 'test',
        cameraId: camId,
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      applyPrivacyGuardPayload(res.data?.privacyGuard);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const applyPersonClassifierPayload = (pc: PersonClassifierView | undefined) => {
    if (!pc) return;
    setData(prev => (prev ? { ...prev, personClassifier: pc } : prev));
    setPcEnabled(Boolean(pc.config.enabled));
    setPcThreshold(String(pc.config.threshold ?? 0.3));
    setPcDeleteEmpty(Boolean(pc.config.deleteEmpty));
    setPcBackfillEnabled(Boolean(pc.config.backfillEnabled));
  };

  const applyStorageAlertPayload = (sa: StorageAlertView | undefined) => {
    if (!sa) return;
    setData(prev => (prev ? { ...prev, storageAlert: sa } : prev));
    setSaEnabled(Boolean(sa.config.enabled));
    setSaDeliveryChannel(sa.config.deliveryChannel ?? 'wechat_first');
    setSaNotifyRecovery(Boolean(sa.config.notifyRecovery));
    setSaWarnFreeBufGb(String(sa.config.warnFreeBufferGb ?? 5));
    setSaCritFreeBufGb(String(sa.config.criticalFreeBufferGb ?? 1.5));
    setSaProtWarnPct(String(sa.config.protectedQuotaWarnPct ?? 75));
    setSaProtCritPct(String(sa.config.protectedQuotaCriticalPct ?? 90));
    setSaCooldownMin(String(sa.config.repeatCooldownMinutes ?? 180));
  };

  const handleSaveStorageAlert = async (e: FormEvent) => {
    e.preventDefault();
    setBusyAction('sa:config');
    try {
      const res = await callCamera<{ storageAlert?: StorageAlertView }>('storage-alert', {
        op: 'config',
        enabled: saEnabled,
        deliveryChannel: saDeliveryChannel,
        notifyRecovery: saNotifyRecovery,
        warnFreeBufferGb: Number(saWarnFreeBufGb) || 5,
        criticalFreeBufferGb: Number(saCritFreeBufGb) || 1.5,
        protectedQuotaWarnPct: Number(saProtWarnPct) || 75,
        protectedQuotaCriticalPct: Number(saProtCritPct) || 90,
        repeatCooldownMinutes: Number(saCooldownMin) || 180,
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      applyStorageAlertPayload(res.data?.storageAlert);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleCheckStorageAlert = async () => {
    setBusyAction('sa:status');
    try {
      const res = await callCamera<{ storageAlert?: StorageAlertView }>('storage-alert', {
        op: 'status',
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      applyStorageAlertPayload(res.data?.storageAlert);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleSavePersonClassifier = async (e: FormEvent) => {
    e.preventDefault();
    setBusyAction('pc:config');
    try {
      const th = Number(pcThreshold);
      const res = await callCamera<{ personClassifier?: PersonClassifierView }>('person-classifier', {
        op: 'config',
        enabled: pcEnabled,
        threshold: Number.isFinite(th) ? th : 0.3,
        deleteEmpty: pcDeleteEmpty,
        backfillEnabled: pcBackfillEnabled,
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      applyPersonClassifierPayload(res.data?.personClassifier);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleDownloadPersonModel = async () => {
    setBusyAction('pc:download');
    try {
      const res = await callCamera<{ personClassifier?: PersonClassifierView }>('person-classifier', {
        op: 'download',
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      applyPersonClassifierPayload(res.data?.personClassifier);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleTestPersonClassifier = async () => {
    const camId = data?.selectedCamera?.id;
    if (!camId) return;
    setBusyAction('pc:test');
    try {
      const res = await callCamera<{ personClassifier?: PersonClassifierView }>('person-classifier', {
        op: 'test',
        cameraId: camId,
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      applyPersonClassifierPayload(res.data?.personClassifier);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const applyGreeterPayload = (g: GreeterView | undefined) => {
    if (!g) return;
    setData(prev => (prev ? { ...prev, greeter: g } : prev));
    if (g.people) {
      setPresenceDrafts(prev => {
        const next = { ...prev };
        for (const person of g.people) {
          next[person.id] = (person.presenceHosts ?? []).join(', ');
        }
        return next;
      });
    }
  };

  const handleSavePersonPresence = async (person: GreeterPersonView) => {
    setBusyAction(`greeter:presence:${person.id}`);
    try {
      const raw = presenceDrafts[person.id] ?? '';
      const hosts = raw
        .split(/[\s,，;；]+/)
        .map(s => s.trim())
        .filter(Boolean);
      const res = await callCamera<{ greeter?: GreeterView }>('greeter', {
        op: 'upsert-person',
        person: {
          id: person.id,
          name: person.name,
          role: person.role,
          enabled: person.enabled,
          presenceHosts: hosts,
        },
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.ok ? `已更新「${person.name}」的手机探测绑定` : res.message);
      applyGreeterPayload(res.data?.greeter);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleScanLanNeighbors = async (personId: string) => {
    setActivePresencePersonId(personId);
    setBusyAction(`greeter:scan:${personId}`);
    try {
      const res = await callCamera<{ neighbors?: LanNeighborView[]; greeter?: GreeterView }>('greeter', {
        op: 'scan-lan',
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        notify('err', res.message);
        return;
      }
      setLanNeighbors(res.data?.neighbors ?? []);
      setLanScanned(true);
      applyGreeterPayload(res.data?.greeter);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handlePickLanHost = (personId: string, ip: string, mac: string) => {
    setPresenceDrafts(prev => {
      const current = (prev[personId] ?? '')
        .split(/[\s,，;；]+/)
        .map(s => s.trim())
        .filter(Boolean);
      for (const candidate of [ip, mac]) {
        if (candidate && !current.includes(candidate)) current.push(candidate);
      }
      return { ...prev, [personId]: current.slice(0, 4).join(', ') };
    });
  };

  const handleSaveGreeterConfig = async (e: FormEvent) => {
    e.preventDefault();
    setBusyAction('greeter:config');
    try {
      const res = await callCamera<{ greeter?: GreeterView }>('greeter', {
        op: 'config',
        enabled: grEnabled,
        quietStart: grQuietStart.trim() || '23:30',
        quietEnd: grQuietEnd.trim() || '07:00',
        awayResetMinutes: Number(grAwayMin) || 120,
        minSimilarity: Number(grMinSim) || 0.36,
        xiaoaiEnabled: grXiaoai,
        cs80Enabled: grCs80,
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      applyGreeterPayload(res.data?.greeter);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleDownloadFaceModels = async () => {
    setBusyAction('greeter:download-models');
    try {
      const res = await callCamera<{ greeter?: GreeterView }>('greeter', { op: 'download-models' });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      applyGreeterPayload(res.data?.greeter);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleAddPerson = async (e: FormEvent) => {
    e.preventDefault();
    if (!newPersonId.trim() || !newPersonName.trim()) return;
    setBusyAction('greeter:add-person');
    try {
      const res = await callCamera<{ greeter?: GreeterView }>('greeter', {
        op: 'upsert-person',
        person: {
          id: newPersonId.trim().toLowerCase(),
          name: newPersonName.trim(),
          role: 'member',
          enabled: true,
        },
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      applyGreeterPayload(res.data?.greeter);
      if (res.ok) {
        setNewPersonId('');
        setNewPersonName('');
      }
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleTogglePersonEnabled = async (p: GreeterPersonView) => {
    setBusyAction(`greeter:toggle:${p.id}`);
    try {
      const res = await callCamera<{ greeter?: GreeterView }>('greeter', {
        op: 'upsert-person',
        person: { id: p.id, name: p.name, role: p.role, enabled: !p.enabled },
      });
      if (!mountedRef.current) return;
      applyGreeterPayload(res.data?.greeter);
      if (!res.ok) notify('err', res.message);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleEnrollCurrent = async (personId: string) => {
    setBusyAction(`greeter:enroll:${personId}`);
    try {
      const res = await callCamera<{ greeter?: GreeterView }>('greeter', {
        op: 'enroll-current',
        personId,
        ...(selectedCam?.id ? { cameraId: selectedCam.id } : {}),
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      applyGreeterPayload(res.data?.greeter);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleTriggerUploadRef = (personId: string) => {
    setUploadPersonId(personId);
    uploadInputRef.current?.click();
  };

  const handleUploadRefFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    const targetPerson = uploadPersonId;
    if (!file || !targetPerson) return;
    setBusyAction(`greeter:upload:${targetPerson}`);
    try {
      const headers: Record<string, string> = {
        'x-camera-person-id': targetPerson,
        'content-type': 'application/octet-stream',
      };
      if (token && !(token === OPEN_AUTH_SENTINEL_TOKEN && hasOpenAuthCookie())) {
        headers.Authorization = `Bearer ${token}`;
      }
      const res = await fetch('/api/camera/ref-upload', {
        method: 'POST',
        headers,
        body: file,
        credentials: 'omit',
        cache: 'no-store',
      });
      const payload = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !payload.ok) {
        notify('err', payload.error || `上传失败 (${res.status})`);
        return;
      }
      notify('ok', `已上传 ${targetPerson} 的参考照`);
      try {
        const idxRes = await callCamera<{ greeter?: GreeterView }>('greeter', { op: 'index-refs' });
        if (mountedRef.current && idxRes.ok && idxRes.data?.greeter) {
          applyGreeterPayload(idxRes.data.greeter);
          return;
        }
      } catch {
        /* fallback to dashboard refresh */
      }
      void loadDashboard(false, false);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleDeleteRef = async (personId: string, filename: string) => {
    setBusyAction(`greeter:delref:${filename}`);
    try {
      const res = await callCamera<{ greeter?: GreeterView }>('greeter', {
        op: 'delete-ref',
        personId,
        filename,
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      applyGreeterPayload(res.data?.greeter);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleRearmGreeter = async () => {
    setBusyAction('greeter:rearm');
    try {
      const res = await callCamera<{ greeter?: GreeterView }>('greeter', { op: 'rearm' });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      applyGreeterPayload(res.data?.greeter);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const handleTestGreeter = async () => {
    setBusyAction('greeter:test');
    try {
      const res = await callCamera<{ greeter?: GreeterView }>('greeter', {
        op: 'test',
        ...(selectedCam?.id ? { cameraId: selectedCam.id } : {}),
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      applyGreeterPayload(res.data?.greeter);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) setBusyAction('');
    }
  };

  const selectedCam = data?.selectedCamera ?? null;
  const classifier = data?.personClassifier;
  const classified = (classifier?.classifiedPersonCount ?? 0) + (classifier?.classifiedEmptyCount ?? 0);
  const recorderCamState = selectedCam ? data?.recorder?.cameras?.[selectedCam.id] : undefined;
  const currentLiveSrc = useMemo(() => {
    if (!data?.streamUrls) return '';
    const base = liveMode === 'main' ? data.streamUrls.liveMainUrl : data.streamUrls.liveSubUrl;
    return `${base}&_r=${liveNonce}`;
  }, [data?.streamUrls, liveMode, liveNonce]);

  const currentSnapSrc = useMemo(() => {
    if (!data?.streamUrls) return '';
    return `${data.streamUrls.snapshotUrl}&_s=${snapNonce}`;
  }, [data?.streamUrls, snapNonce]);

  const segmentSeconds = data?.config.segmentSeconds ?? 60;
  const activeRecMeta = useMemo(
    () => (activeRec ? formatSegmentRange(activeRec, segmentSeconds) : null),
    [activeRec, segmentSeconds],
  );
  const periods = useMemo(() => playbackPeriods(recItems, segmentSeconds), [recItems, segmentSeconds]);
  const dayBytes = useMemo(() => recItems.reduce((total, item) => total + item.sizeBytes, 0), [recItems]);
  const cleanableDayCount = useMemo(
    () => (recBucket === 'raw' ? recItems.filter(c => !c.marked && !c.recordingActive).length : 0),
    [recBucket, recItems],
  );
  const activeIndex = activeRec ? recItems.findIndex(i => i.relPath === activeRec.relPath) : -1;
  const periodIndex = activeRec ? periods.findIndex(p => p.first.relPath <= activeRec.relPath && activeRec.relPath <= p.last.relPath) : -1;
  const period = activeRec?.bucket === 'raw' ? periods[periodIndex] : undefined;
  const position = period && activeRec ? Math.min(period.end - 1, startSecond(activeRec) + elapsed) : 0;
  const earlierRec = periodIndex >= 0 ? periods[periodIndex + 1]?.first : undefined;
  const newerRec = periods[periodIndex - 1]?.first;
  const nextClip = activeIndex > 0 ? recItems[activeIndex - 1] : undefined;

  const getActiveVideo = useCallback(() => slotVideoRefs.current[activeSlotRef.current], []);

  const releaseVideoElement = useCallback((slot: 0 | 1) => {
    slotLoadedSrcRef.current[slot] = '';
    const el = slotVideoRefs.current[slot];
    if (!el) return;
    el.pause();
    el.muted = true;
    if (el.hasAttribute('src')) {
      el.removeAttribute('src');
      el.load();
    }
  }, []);

  const pauseBackgroundPlayback = useCallback(() => {
    playOnReady.current = false;
    for (const slot of [0, 1] as const) {
      const el = slotVideoRefs.current[slot];
      if (el) {
        el.pause();
        el.muted = true;
      }
    }
    setPaused(true);
  }, []);

  const attemptPlay = useCallback((video: HTMLVideoElement, slot: 0 | 1) => {
    if (inspectOpenRef.current) {
      video.pause();
      video.muted = true;
      setPaused(true);
      return Promise.resolve();
    }
    const source = video.currentSrc;
    video.muted = slot === activeSlotRef.current ? mutedRef.current : true;
    return video.play().catch(async error => {
      if (inspectOpenRef.current || slot !== activeSlotRef.current || video !== slotVideoRefs.current[slot] || video.currentSrc !== source || error.name === 'AbortError') return;
      if (error.name === 'NotAllowedError' && !video.muted) {
        video.muted = true;
        mutedRef.current = true;
        setMuted(true);
        try {
          if (inspectOpenRef.current) return;
          await video.play();
          return;
        } catch { /* Show the manual control if muted playback is also blocked. */ }
      }
      if (!inspectOpenRef.current && slot === activeSlotRef.current && video === slotVideoRefs.current[slot] && video.currentSrc === source) {
        setPaused(video.paused);
      }
    });
  }, []);

  useEffect(() => {
    inspectOpenRef.current = inspectOpen;
    if (inspectOpen) {
      pauseBackgroundPlayback();
    }
  }, [inspectOpen, pauseBackgroundPlayback]);

  useEffect(() => () => {
    slotVideoRefs.current[0]?.pause();
    slotVideoRefs.current[1]?.pause();
  }, []);

  useEffect(() => {
    if (liveMode !== 'snapshot' && currentLiveSrc) {
      setLiveStatus('connecting');
    }
  }, [currentLiveSrc, liveMode]);

  useEffect(() => {
    const el = slotVideoRefs.current[activeSlot];
    if (el) el.playbackRate = playbackRate;
  }, [playbackRate, activeSlot, videoSlots]);

  useEffect(() => {
    for (const slot of [0, 1] as const) {
      const el = slotVideoRefs.current[slot];
      if (el) el.muted = slot === activeSlot && !inspectOpen ? muted : true;
    }
  }, [muted, activeSlot, videoSlots, inspectOpen]);

  // Keep slots synced when activeRec is changed externally (e.g. loadRecordings initial pick / date switch)
  useEffect(() => {
    if (!activeRec) {
      releaseVideoElement(0);
      releaseVideoElement(1);
      const cleared: [PlaybackSlot<RecordingItemView>, PlaybackSlot<RecordingItemView>] = [
        { clip: null, src: '', nonce: 0 },
        { clip: null, src: '', nonce: 0 },
      ];
      videoSlotsRef.current = cleared;
      setVideoSlots(cleared);
      standbyFailedRef.current = false;
      logicalClipTimeRef.current = 0;
      pendingSeekRef.current = null;
      return;
    }
    const curSlot = activeSlotRef.current;
    const curEntry = videoSlotsRef.current[curSlot];
    if (
      curEntry.clip &&
      clipKey(curEntry.clip) === clipKey(activeRec) &&
      (!activeRec.recordingActive || curEntry.clip.playUrl === activeRec.playUrl) &&
      curEntry.src
    ) {
      return;
    }
    const standbySlot = (1 - curSlot) as 0 | 1;
    releaseVideoElement(curSlot);
    releaseVideoElement(standbySlot);
    const useNonce = activeRec.recordingActive ? ++nonceRef.current : 0;
    const nextSlots: [PlaybackSlot<RecordingItemView>, PlaybackSlot<RecordingItemView>] = [
      { clip: null, src: '', nonce: 0 },
      { clip: null, src: '', nonce: 0 },
    ];
    nextSlots[curSlot] = {
      clip: activeRec,
      src: buildRecordingSrc(activeRec.playUrl, useNonce),
      nonce: useNonce,
    };
    videoSlotsRef.current = nextSlots;
    setVideoSlots(nextSlots);
    standbyFailedRef.current = false;
    logicalClipTimeRef.current = 0;
    pendingSeekRef.current = null;
    setRecStatus('loading');
  }, [activeRec, releaseVideoElement]);

  // Preload next completed raw clip into the standby video slot while active clip is playing
  useEffect(() => {
    const standby = (1 - activeSlot) as 0 | 1;
    const clearStandbySlot = () => {
      const sb = videoSlotsRef.current[standby];
      if (!sb.clip && !sb.src) return;
      releaseVideoElement(standby);
      const nextSlots: [PlaybackSlot<RecordingItemView>, PlaybackSlot<RecordingItemView>] = [
        { ...videoSlotsRef.current[0] },
        { ...videoSlotsRef.current[1] },
      ];
      nextSlots[standby] = { clip: null, src: '', nonce: 0 };
      videoSlotsRef.current = nextSlots;
      setVideoSlots(nextSlots);
    };

    if (tab !== 'recordings' || inspectOpen) {
      pauseBackgroundPlayback();
      clearStandbySlot();
      return;
    }

    if (nextClip && shouldPreloadNextClip(activeRec, nextClip, recStatus === 'playing')) {
      const sb = videoSlotsRef.current[standby];
      if (sb.clip && clipKey(sb.clip) === clipKey(nextClip) && sb.src) return;
      releaseVideoElement(standby);
      standbyFailedRef.current = false;
      const nextSlots: [PlaybackSlot<RecordingItemView>, PlaybackSlot<RecordingItemView>] = [
        { ...videoSlotsRef.current[0] },
        { ...videoSlotsRef.current[1] },
      ];
      nextSlots[standby] = {
        clip: nextClip,
        src: buildRecordingSrc(nextClip.playUrl, 0),
        nonce: 0,
      };
      videoSlotsRef.current = nextSlots;
      setVideoSlots(nextSlots);
    } else if (recStatus === 'playing' || !activeRec || recBucket !== 'raw' || !nextClip || nextClip.recordingActive) {
      clearStandbySlot();
    }
  }, [tab, recBucket, activeSlot, recStatus, activeRec, nextClip, inspectOpen, pauseBackgroundPlayback, releaseVideoElement]);

  const selectRecording = useCallback((item: RecordingItemView, forceRefresh = false, offset = 0, stayPaused = false) => {
    const shouldStayPaused = stayPaused || inspectOpenRef.current;
    const clampedOffset = Math.max(0, offset);
    previewRef.current = null;
    setPreview(null);
    logicalClipTimeRef.current = clampedOffset;
    pendingSeekRef.current = clampedOffset > 0 ? clampedOffset : null;
    setElapsed(Math.floor(clampedOffset));

    const prevSlot = activeSlotRef.current;
    const res = resolveSlotSelection({
      slots: videoSlotsRef.current,
      activeSlot: prevSlot,
      target: item,
      forceRefresh,
      nextNonce: ++nonceRef.current,
      standbyFailed: standbyFailedRef.current,
    });

    if (res.reusedStandby) {
      const nextSlot = res.activeSlot;
      const nextVideo = slotVideoRefs.current[nextSlot];
      const expectedSrc = res.slots[nextSlot].src;
      const standbyReady = Boolean(
        nextVideo &&
        isStandbySlotReady({
          expectedSrc,
          loadedSrc: slotLoadedSrcRef.current[nextSlot],
          domSrc: nextVideo.getAttribute('src'),
          readyState: nextVideo.readyState,
        }),
      );
      // Flip activeSlotRef and release the previous slot immediately so stale frames/events cannot leak
      activeSlotRef.current = nextSlot;
      setActiveSlot(nextSlot);
      releaseVideoElement(prevSlot);
      videoSlotsRef.current = res.slots;
      setVideoSlots(res.slots);
      standbyFailedRef.current = false;
      setActiveRec(item);

      if (nextVideo) {
        nextVideo.muted = inspectOpenRef.current ? true : mutedRef.current;
        nextVideo.playbackRate = playbackRate;
        if (nextVideo.readyState >= 1) {
          const maxSafe = Number.isFinite(nextVideo.duration) && nextVideo.duration > 0.5
            ? Math.max(0, nextVideo.duration - 0.5)
            : clampedOffset;
          const targetSec = Math.min(clampedOffset, maxSafe);
          logicalClipTimeRef.current = targetSec;
          if (Math.abs(nextVideo.currentTime - targetSec) > 0.05) {
            pendingSeekRef.current = targetSec;
            nextVideo.currentTime = targetSec;
          } else {
            pendingSeekRef.current = null;
          }
          seekOffset.current = 0;
        } else {
          seekOffset.current = clampedOffset;
        }
      } else {
        seekOffset.current = clampedOffset;
      }

      if (shouldStayPaused) {
        playOnReady.current = false;
        nextVideo?.pause();
        setPaused(true);
        setRecStatus(standbyReady ? 'playing' : 'loading');
      } else if (standbyReady && nextVideo) {
        playOnReady.current = false;
        setRecStatus('playing');
        setPaused(false);
        void attemptPlay(nextVideo, nextSlot);
      } else {
        playOnReady.current = true;
        setRecStatus('loading');
        setPaused(true);
      }
      return;
    }

    if (res.unchanged) {
      const video = slotVideoRefs.current[prevSlot];
      if (video && video.readyState >= 1) {
        const maxSafe = Number.isFinite(video.duration) && video.duration > 0.5
          ? Math.max(0, video.duration - 0.5)
          : clampedOffset;
        const targetSec = Math.min(clampedOffset, maxSafe);
        logicalClipTimeRef.current = targetSec;
        seekOffset.current = 0;
        if (Math.abs(video.currentTime - targetSec) > 0.05) {
          pendingSeekRef.current = targetSec;
          video.currentTime = targetSec;
        } else {
          pendingSeekRef.current = null;
        }
      } else {
        seekOffset.current = clampedOffset;
      }
      if (shouldStayPaused) {
        playOnReady.current = false;
        video?.pause();
        setPaused(true);
      } else if (video && video.readyState >= 2) {
        playOnReady.current = false;
        setRecStatus('playing');
        setPaused(false);
        void attemptPlay(video, prevSlot);
      } else {
        playOnReady.current = true;
        setRecStatus('loading');
      }
      return;
    }

    const standbySlot = (1 - prevSlot) as 0 | 1;
    releaseVideoElement(prevSlot);
    releaseVideoElement(standbySlot);
    videoSlotsRef.current = res.slots;
    setVideoSlots(res.slots);
    standbyFailedRef.current = false;
    playOnReady.current = !shouldStayPaused;
    seekOffset.current = clampedOffset;
    setActiveRec(item);
    setRecStatus('loading');
  }, [attemptPlay, playbackRate, releaseVideoElement]);

  const applyClipMarkState = useCallback((relPath: string, marked: boolean, markedAt: number | null) => {
    setRecItems(prev => prev.map(entry => (
      entry.bucket === 'raw' && entry.relPath === relPath
        ? { ...entry, marked, markedAt }
        : entry
    )));
    setActiveRec(prev => (
      prev && prev.bucket === 'raw' && prev.relPath === relPath
        ? { ...prev, marked, markedAt }
        : prev
    ));
    const updatedSlots: [PlaybackSlot<RecordingItemView>, PlaybackSlot<RecordingItemView>] = [
      videoSlotsRef.current[0].clip?.bucket === 'raw' && videoSlotsRef.current[0].clip.relPath === relPath
        ? { ...videoSlotsRef.current[0], clip: { ...videoSlotsRef.current[0].clip, marked, markedAt } }
        : videoSlotsRef.current[0],
      videoSlotsRef.current[1].clip?.bucket === 'raw' && videoSlotsRef.current[1].clip.relPath === relPath
        ? { ...videoSlotsRef.current[1], clip: { ...videoSlotsRef.current[1].clip, marked, markedAt } }
        : videoSlotsRef.current[1],
    ];
    videoSlotsRef.current = updatedSlots;
    setVideoSlots(updatedSlots);
  }, []);

  const handleToggleMark = useCallback(async (item: InspectRecordingItem): Promise<boolean | null> => {
    if (item.bucket !== 'raw' || markingRelPathsRef.current.has(item.relPath)) return null;
    markingRelPathsRef.current.add(item.relPath);
    const prevMarked = Boolean(item.marked);
    const prevMarkedAt = item.markedAt ?? null;
    const optimisticMarked = !prevMarked;
    const optimisticAt = optimisticMarked ? Date.now() : null;
    applyClipMarkState(item.relPath, optimisticMarked, optimisticAt);
    try {
      const res = await callCamera<{ relPath: string; marked: boolean; markedAt: number | null }>('mark-raw', {
        cameraId: item.cameraId,
        relPath: item.relPath,
        marked: optimisticMarked,
      });
      if (!mountedRef.current) return null;
      if (!res.ok || !res.data) {
        applyClipMarkState(item.relPath, prevMarked, prevMarkedAt);
        notify('err', res.message || '标记操作失败');
        return null;
      }
      const { marked: nextMarked, markedAt: nextMarkedAt } = res.data;
      applyClipMarkState(item.relPath, nextMarked, nextMarkedAt);
      const range = formatClipClockRange(item, segmentSeconds);
      notify('ok', nextMarked ? `已标记保护 ${range}（禁止删除）` : `已取消保护标记 ${range}`);
      return nextMarked;
    } catch (err) {
      if (mountedRef.current) {
        applyClipMarkState(item.relPath, prevMarked, prevMarkedAt);
        notify('err', errorText(err));
      }
      return null;
    } finally {
      markingRelPathsRef.current.delete(item.relPath);
    }
  }, [applyClipMarkState, callCamera, segmentSeconds]);

  const requestRawDeletion = (clips: RecordingItemView[]) => {
    const unmarked = clips.filter(clip => !clip.marked);
    if (!unmarked.length) {
      notify('err', '选中的片段均已标记保护，无法删除');
      return;
    }
    const cutoff = Date.now() - 120_000;
    const files = unmarked.filter(clip => !clip.recordingActive && clip.mtimeMs < cutoff);
    const first = files[0];
    const last = files.at(-1);
    if (!first || !last) {
      notify('err', '未标记的片段仍在录制或刚结束，请两分钟后刷新再试');
      return;
    }
    const from = playbackClock(startSecond(first));
    const to = playbackClock(startSecond(last) + (last.durationSec ?? segmentSeconds));
    const bytes = files.reduce((sum, clip) => sum + clip.sizeBytes, 0);
    const skippedMarked = clips.length - unmarked.length;
    const skippedActive = unmarked.length - files.length;
    setRawDeletion({
      files,
      description: `${first.date} ${from} – ${to}，共 ${files.length} 个片段（${formatBytes(bytes)}）。` +
        (skippedMarked ? `已保留 ${skippedMarked} 个标记保护片段。` : '') +
        (skippedActive ? `保留正在录制或刚结束的 ${skippedActive} 个片段。` : '') +
        '删除后无法恢复，已收藏的副本不受影响。',
    });
  };

  const deleteRaw = async () => {
    if (!rawDeletion || busyAction) return;
    const { files } = rawDeletion;
    const first = files[0]!;
    setBusyAction('delete-raw');
    try {
      const res = await callCamera('delete-raw', {
        cameraId: first.cameraId, date: first.date, confirm: true,
        files: files.map(item => [item.filename, item.sizeBytes, item.mtimeMs]),
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) {
        setRawDeletion(null);
        await loadRecordings('raw', first.date, first.cameraId);
        void loadDashboard(false, false);
      }
    }
  };

  const requestPruneUnmarkedDay = useCallback((targetDate: string, clips: RecordingItemView[]) => {
    const cameraId = selectedCamId || data?.selectedCamera?.id || clips[0]?.cameraId || '';
    if (!targetDate || !cameraId) {
      notify('err', '请先选择有效摄像头与录像日期');
      return;
    }
    const unmarked = clips.filter(clip => !clip.marked);
    const markedCount = clips.length - unmarked.length;
    if (!unmarked.length) {
      notify('err', `${targetDate} 的片段均已标记保护，没有可清理的片段`);
      return;
    }
    const cutoff = Date.now() - 120_000;
    const cleanable = unmarked.filter(clip => !clip.recordingActive && clip.mtimeMs < cutoff);
    const activeCount = unmarked.length - cleanable.length;
    if (!cleanable.length) {
      notify('err', `${targetDate} 未标记的片段仍在录制或刚结束，请两分钟后刷新再试`);
      return;
    }
    const bytes = cleanable.reduce((sum, clip) => sum + clip.sizeBytes, 0);
    setPruneDayTarget({
      cameraId,
      date: targetDate,
      description: `将永久删除 ${targetDate} 共 ${cleanable.length} 个未标记保护的原片片段（约 ${formatBytes(bytes)}）。` +
        (markedCount ? `将保留 ${markedCount} 个已标记保护片段。` : '') +
        (activeCount ? `将跳过正在录制或刚结束的 ${activeCount} 个片段。` : '') +
        '删除后无法恢复，已收藏的副本不受影响。',
    });
  }, [data?.selectedCamera?.id, selectedCamId]);

  const handlePruneUnmarkedDay = async () => {
    if (!pruneDayTarget || busyAction) return;
    const target = pruneDayTarget;
    setBusyAction('prune-unmarked-day');
    let nextDateToLoad = target.date;
    try {
      const res = await callCamera<{
        date: string;
        deletedCount: number;
        freedBytes: number;
        keptMarkedCount: number;
        keptActiveCount: number;
      }>('prune-unmarked-day', {
        cameraId: target.cameraId,
        date: target.date,
        confirm: true,
      });
      if (!mountedRef.current) return;
      notify(res.ok ? 'ok' : 'err', res.message);
      if (res.ok && res.data && res.data.keptMarkedCount === 0 && res.data.keptActiveCount === 0) {
        nextDateToLoad = '';
      }
    } catch (err) {
      if (mountedRef.current) notify('err', errorText(err));
    } finally {
      if (mountedRef.current) {
        setPruneDayTarget(null);
        setBusyAction('');
        if (!nextDateToLoad) setRecDate('');
        await loadRecordings('raw', nextDateToLoad, target.cameraId);
        void loadDashboard(false, false);
      }
    }
  };

  const handleRefreshActiveRecording = () => {
    if (activeRec) {
      selectRecording(activeRec, true, 0, false);
    } else {
      playOnReady.current = true;
      setRecStatus('loading');
    }
    void loadRecordings(recBucket, recDate);
  };

  const seekPeriod = useCallback((second: number) => {
    previewRef.current = null;
    setPreview(null);
    const video = getActiveVideo();
    if (!period) {
      if (activeRecRef.current?.bucket === 'saved' && video) video.currentTime = second;
      return;
    }
    const target = Math.max(period.start, Math.min(period.end - 1, second));
    const hit = locateRecording(recItemsRef.current, target, segmentSeconds);
    if (!hit) return;
    if (video && video.readyState >= 1 && hit.clip.relPath === activeRecRef.current?.relPath) {
      const maxSafe = Number.isFinite(video.duration) && video.duration > 0.5
        ? Math.max(0, video.duration - 0.5)
        : hit.offset;
      const targetSec = Math.min(hit.offset, maxSafe);
      logicalClipTimeRef.current = targetSec;
      pendingSeekRef.current = targetSec;
      video.currentTime = targetSec;
      setElapsed(Math.floor(targetSec));
    } else {
      selectRecording(hit.clip, false, hit.offset, Boolean(video?.paused && !video.ended));
    }
  }, [getActiveVideo, period, segmentSeconds, selectRecording]);

  const togglePlayback = useCallback(() => {
    if (inspectOpenRef.current) return;
    const video = getActiveVideo();
    if (!video) return;
    playOnReady.current = false;
    if (video.paused) void attemptPlay(video, activeSlotRef.current);
    else video.pause();
  }, [attemptPlay, getActiveVideo]);

  const seekRecordingBy = useCallback((deltaSec: number) => {
    const el = getActiveVideo();
    const curClip = videoSlotsRef.current[activeSlotRef.current].clip ?? activeRecRef.current;
    if (!curClip) return;
    const effective = resolveEffectiveClipTime({
      pendingSeekSec: pendingSeekRef.current,
      logicalClipSec: logicalClipTimeRef.current,
      videoCurrentTime: el?.currentTime ?? 0,
      videoReadyState: el?.readyState ?? 0,
      videoSeeking: Boolean(el?.seeking),
    });
    if (period && curClip.bucket === 'raw') {
      seekPeriod(startSecond(curClip) + effective + deltaSec);
      return;
    }
    if (!el) return;
    const maxDur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : Infinity;
    const targetSec = Math.max(0, Math.min(maxDur, effective + deltaSec));
    logicalClipTimeRef.current = targetSec;
    pendingSeekRef.current = targetSec;
    el.currentTime = targetSec;
  }, [getActiveVideo, period, seekPeriod]);

  const togglePlaybackFullscreen = useCallback(() => {
    if (!document.fullscreenEnabled) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    } else {
      void playerPanel.current?.requestFullscreen().catch(() => undefined);
    }
  }, []);

  const stepAdjacentClip = useCallback((direction: -1 | 1) => {
    const curClip = videoSlotsRef.current[activeSlotRef.current].clip ?? activeRecRef.current;
    const target = resolveAdjacentPlaybackClip({
      items: recItemsRef.current,
      active: curClip,
      bucket: recBucket,
      direction,
    });
    if (target) {
      selectRecording(target, false, 0, false);
    }
  }, [recBucket, selectRecording]);

  useEffect(() => {
    if (tab === 'recordings' && !inspectOpenRef.current) {
      playOnReady.current = true;
      playbackArea.current?.focus({ preventScroll: true });
    }
  }, [tab]);

  // Unified global playback keyboard shortcuts matching CameraInspectDialog
  useEffect(() => {
    if (tab !== 'recordings' || inspectOpen) return;
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
      }
      if (document.querySelector('[role="alertdialog"]')) return;
      const target = event.target;
      if (target instanceof HTMLElement) {
        const ownerDialog = playbackArea.current?.closest('[role="dialog"]');
        const targetDialog = target.closest('[role="dialog"], [role="alertdialog"]');
        if (targetDialog && targetDialog !== ownerDialog) return;
        if (target.isContentEditable || target.closest('input:not([type="range"]), textarea, select, [role="combobox"], [role="alertdialog"]')) {
          return;
        }
      }

      const lower = event.key.toLowerCase();
      if (lower === 'b' && !event.repeat) {
        const rel = videoSlotsRef.current[activeSlotRef.current].clip?.relPath || activeRecRef.current?.relPath;
        const current = rel
          ? (recItemsRef.current.find(i => i.relPath === rel) ?? videoSlotsRef.current[activeSlotRef.current].clip ?? activeRecRef.current)
          : null;
        if (!current || current.bucket !== 'raw') return;
        event.preventDefault();
        event.stopPropagation();
        revealControls();
        void handleToggleMark(current);
        return;
      }

      if (!activeRecRef.current) return;

      if (lower === 'f' && !event.repeat && document.fullscreenEnabled) {
        event.preventDefault();
        event.stopPropagation();
        togglePlaybackFullscreen();
        return;
      }

      if ((event.code === 'Space' || event.key === ' ') && !event.repeat) {
        if (target instanceof HTMLElement && target.closest('button, a, [role="button"]')) return;
        event.preventDefault();
        event.stopPropagation();
        revealControls();
        togglePlayback();
        return;
      }

      if (event.key === 'Enter' && !event.repeat) {
        if (target !== playbackArea.current && target !== playerPanel.current && !(target instanceof HTMLVideoElement)) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        revealControls();
        togglePlayback();
        return;
      }

      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        event.stopPropagation();
        revealControls();
        seekRecordingBy(event.key === 'ArrowLeft' ? -10 : 10);
        return;
      }

      if (event.key === '[' || event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        revealControls();
        stepAdjacentClip(-1);
        return;
      }

      if (event.key === ']' || event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        revealControls();
        stepAdjacentClip(1);
      }
    };
    window.addEventListener('keydown', onWindowKeyDown, true);
    return () => window.removeEventListener('keydown', onWindowKeyDown, true);
  }, [
    tab,
    inspectOpen,
    handleToggleMark,
    revealControls,
    seekRecordingBy,
    stepAdjacentClip,
    togglePlayback,
    togglePlaybackFullscreen,
  ]);

  if (loading && !data) {
    return (
      <div className="flex h-full min-h-48 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
        <Spinner className="size-4" />
        <span>正在读取 196 本地摄像头与录像状态…</span>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col gap-2.5 lg:overflow-hidden">
      {/* Merged single-row top bar: view switcher + device/storage telemetry + actions */}
      <div className="flex shrink-0 items-center justify-between gap-2 rounded-xl border bg-card px-3 py-2 max-md:flex-wrap">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden max-md:flex-wrap">
          <div className="inline-flex shrink-0 items-center rounded-lg bg-muted p-0.5">
            <Button
              type="button"
              size="xs"
              variant={tab === 'live' ? 'default' : 'ghost'}
              onClick={() => handleTabChange('live')}
            >
              实时监控
            </Button>
            <Button
              type="button"
              size="xs"
              variant={tab === 'recordings' ? 'default' : 'ghost'}
              onClick={() => handleTabChange('recordings')}
            >
              原片回放
            </Button>
            <Button
              type="button"
              size="xs"
              variant={tab === 'greeter' ? 'default' : 'ghost'}
              onClick={() => handleTabChange('greeter')}
            >
              迎宾认人
            </Button>
            <Button
              type="button"
              size="xs"
              variant={tab === 'config' ? 'default' : 'ghost'}
              onClick={() => handleTabChange('config')}
            >
              配置
            </Button>
          </div>

          <div
            className="flex min-w-0 items-center gap-1 text-xs"
            title={selectedCam ? `${selectedCam.name} (${selectedCam.host})` : '未配置摄像头'}
          >
            <VideoIcon className="size-3.5 shrink-0 text-primary" />
            <span className="truncate font-medium">
              {selectedCam ? selectedCam.name : '未配置摄像头'}
            </span>
          </div>

          {data?.config?.cameras && data.config.cameras.length > 1 && (
            <div className="flex shrink-0 items-center gap-1">
              {data.config.cameras.map(cam => (
                <Button
                  key={cam.id}
                  type="button"
                  size="xs"
                  variant={cam.id === selectedCam?.id ? 'secondary' : 'ghost'}
                  onClick={() => handleCameraSwitch(cam.id)}
                >
                  {cam.name}
                </Button>
              ))}
            </div>
          )}

          <Badge size="sm" variant={data?.go2rtc?.running ? 'default' : 'secondary'} className="whitespace-nowrap">
            go2rtc {data?.go2rtc?.running ? '在线' : '离线'}
          </Badge>
          <Badge size="sm" variant={recorderCamState?.active ? 'default' : 'outline'} className="whitespace-nowrap">
            {data?.recorder?.storagePaused ? '空间不足暂停' : recorderCamState?.active ? '4K 录像中' : '未录像'}
          </Badge>
          {data?.online !== null && data?.online !== undefined && (
            <Badge size="sm" variant={data.online ? 'default' : 'destructive'} className="whitespace-nowrap">
              ONVIF {data.online ? '在线' : '不可达'}
            </Badge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {data?.storage && (
            <span
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs tabular-nums text-muted-foreground"
              title={
                `${data.config.preserveRecordings ? '已暂停自动清理 · ' : ''}${formatBytes(data.storage.totalBytes)}` +
                `${!data.config.preserveRecordings ? `/${data.storage.maxStorageGb}GB` : ''}` +
                `${!data.config.preserveRecordings && data.storage.estimatedDays != null ? ` · 按配额估算可回看 ${data.storage.estimatedDays.toFixed(1)} 天` : ''}` +
                `${data.storage.fsFreeBytes !== null ? ` · 余 ${formatBytes(data.storage.fsFreeBytes)}` : ''}`
              }
            >
              <HardDriveIcon className="size-3.5 shrink-0" />
              <span>
                {data.config.preserveRecordings ? '已暂停清理 · ' : ''}{formatBytes(data.storage.totalBytes)}
                {!data.config.preserveRecordings && `/${data.storage.maxStorageGb}GB`}
                {data.storage.fsFreeBytes !== null ? ` · 余 ${formatBytes(data.storage.fsFreeBytes)}` : ''}
              </span>
            </span>
          )}
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="shrink-0"
            disabled={!selectedCam || Boolean(busyAction)}
            onClick={() => void handleNtpSync()}
          >
            <ClockIcon className="size-3.5" />
            <span>校时</span>
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="shrink-0"
            disabled={Boolean(busyAction)}
            onClick={() => {
              void loadDashboard(true, false);
              if (tab === 'recordings') void loadRecordings(recBucket, recDate);
            }}
          >
            <RefreshCwIcon className={busyAction.startsWith('refresh') ? 'size-3.5 animate-spin' : 'size-3.5'} />
            <span>刷新</span>
          </Button>
        </div>
      </div>

      {data?.storageAlert?.health && data.storageAlert.health.level !== 'ok' && (
        <div
          className={
            data.storageAlert.health.level === 'critical'
              ? 'flex shrink-0 items-start justify-between gap-3 rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive'
              : 'flex shrink-0 items-start justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300'
          }
        >
          <div className="flex min-w-0 items-start gap-2">
            <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
            <div className="min-w-0 space-y-0.5">
              <div className="font-medium">
                {data.storageAlert.health.level === 'critical'
                  ? (data.storageAlert.health.issues.some(i => i.code === 'storage_io_error' || i.code === 'storage_dir_missing' || i.code === 'fs_unreadable')
                      ? '摄像头录像磁盘异常（硬盘可能已掉线或未挂载，当前无法录像）'
                      : data.storageAlert.health.issues.every(i => i.code === 'recorder_offline' || i.code === 'recorder_stale' || i.code.startsWith('camera_worker_inactive:'))
                        ? '摄像头录制服务异常（当前可能正在漏录画面）'
                        : '摄像头存储严重告警（已接近不可用，可能漏录画面）')
                  : '摄像头存储空间预警'}
              </div>
              <ul className="list-disc pl-4 space-y-0.5">
                {data.storageAlert.health.issues.map(issue => (
                  <li key={issue.code}>{issue.summary}</li>
                ))}
              </ul>
            </div>
          </div>
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="shrink-0"
            onClick={() => handleTabChange('recordings')}
          >
            去清理录像
          </Button>
        </div>
      )}

      {tab === 'live' && (
        !selectedCam ? (
          <div className="flex flex-1 items-center justify-center rounded-xl border bg-card text-sm text-muted-foreground">
            请先在「配置」页添加一台局域网摄像头。
          </div>
        ) : (
          <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1fr)_312px] lg:overflow-hidden">
            {/* Left primary video stage: fills exact remaining height with object-contain */}
            <div className="flex min-h-64 flex-col overflow-hidden rounded-xl border bg-card lg:min-h-0">
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
                <div className="flex items-center gap-2 text-xs">
                  <span className="font-medium">{selectedCam.name} · 实时画面</span>
                  <span className="text-muted-foreground">
                    {liveMode === 'main'
                      ? '4K HEVC 原流'
                      : liveMode === 'sub'
                        ? '640×360 H.264 流畅流'
                        : '196 实时 JPEG 抓拍'}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <div className="inline-flex items-center rounded-md bg-muted p-0.5">
                    <Button
                      type="button"
                      size="xs"
                      variant={liveMode === 'sub' ? 'default' : 'ghost'}
                      onClick={() => {
                        setLiveMode('sub');
                        setLiveNonce(n => n + 1);
                      }}
                    >
                      流畅
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant={liveMode === 'main' ? 'default' : 'ghost'}
                      onClick={() => {
                        setLiveMode('main');
                        setLiveNonce(n => n + 1);
                      }}
                    >
                      4K
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant={liveMode === 'snapshot' ? 'default' : 'ghost'}
                      onClick={() => {
                        setLiveMode('snapshot');
                        setSnapNonce(n => n + 1);
                      }}
                    >
                      抓拍图
                    </Button>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      if (liveMode === 'snapshot') setSnapNonce(n => n + 1);
                      else setLiveNonce(n => n + 1);
                    }}
                  >
                    <RotateCcwIcon className="size-3.5" />
                    <span>重连</span>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={busyAction === 'snapshot'}
                    onClick={() => void handleSnapshot()}
                  >
                    <CameraIcon className="size-3.5" />
                    <span>截图</span>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => handleTabChange('recordings')}
                  >
                    <FilmIcon className="size-3.5" />
                    <span>看回放</span>
                  </Button>
                </div>
              </div>

              <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black">
                <div className="pointer-events-none absolute top-2.5 left-2.5 z-10 inline-flex items-center gap-1.5 rounded-full bg-black/65 px-2.5 py-1 text-[11px] font-medium text-white backdrop-blur-sm">
                  {liveMode === 'snapshot' ? (
                    <>
                      <span className="size-2 rounded-full bg-sky-400" />
                      <span>静态抓拍</span>
                    </>
                  ) : liveStatus === 'playing' ? (
                    <>
                      <span className="size-2 animate-pulse rounded-full bg-rose-500" />
                      <span>直播中 · {liveMode === 'main' ? '4K 原流' : '流畅 H.264'}</span>
                    </>
                  ) : liveStatus === 'error' ? (
                    <>
                      <span className="size-2 rounded-full bg-red-500" />
                      <span>连接中断</span>
                    </>
                  ) : (
                    <>
                      <span className="size-2 animate-pulse rounded-full bg-amber-400" />
                      <span>正在连接实时流…</span>
                    </>
                  )}
                </div>

                {liveMode === 'snapshot' ? (
                  <img
                    src={currentSnapSrc}
                    alt={`${selectedCam.name} 实时抓拍`}
                    className="h-full w-full object-contain"
                  />
                ) : (
                  <>
                    <video
                      key={currentLiveSrc}
                      src={currentLiveSrc}
                      controls
                      autoPlay
                      muted
                      playsInline
                      onLoadStart={() => setLiveStatus('connecting')}
                      onCanPlay={() => setLiveStatus('playing')}
                      onPlaying={() => setLiveStatus('playing')}
                      onWaiting={() => setLiveStatus('connecting')}
                      onError={() => setLiveStatus('error')}
                      className="h-full w-full object-contain"
                    />
                    {liveStatus === 'connecting' && (
                      <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/35">
                        <div className="inline-flex items-center gap-2 rounded-lg bg-black/75 px-3 py-1.5 text-xs text-white">
                          <Spinner className="size-3.5" />
                          <span>正在拉取摄像头实时画面…</span>
                        </div>
                      </div>
                    )}
                    {liveStatus === 'error' && (
                      <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-black/75 p-4 text-center text-xs text-white">
                        <div className="inline-flex items-center gap-1.5 font-medium text-red-300">
                          <AlertCircleIcon className="size-4" />
                          <span>
                            {liveMode === 'main'
                              ? '4K HEVC 原流加载失败（部分浏览器不支持实时解码 H.265）'
                              : '实时流连接中断，请尝试重新连接'}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center justify-center gap-2">
                          <Button
                            type="button"
                            size="xs"
                            variant="secondary"
                            onClick={() => setLiveNonce(n => n + 1)}
                          >
                            重新连接
                          </Button>
                          {liveMode === 'main' && (
                            <Button
                              type="button"
                              size="xs"
                              variant="default"
                              onClick={() => {
                                setLiveMode('sub');
                                setLiveNonce(n => n + 1);
                              }}
                            >
                              切到流畅 H.264
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => {
                              setLiveMode('snapshot');
                              setSnapNonce(n => n + 1);
                            }}
                          >
                            改看实时抓拍
                          </Button>
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>

            {/* Right control dock: compact PTZ + scrollable AI vision card */}
            <div className="flex min-h-0 flex-col gap-2.5 lg:overflow-hidden">
              {/* Compact PTZ & Presets card */}
              <div className="flex shrink-0 flex-col gap-2 rounded-xl border bg-card p-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium">云台与预置位</span>
                  <span className="text-[11px] text-muted-foreground">ONVIF</span>
                </div>

                <div className="flex items-start gap-3">
                  <div className="grid shrink-0 grid-cols-3 gap-1">
                    <div />
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="outline"
                      aria-label="向上"
                      disabled={Boolean(busyAction)}
                      onClick={() => void handlePtz('up')}
                    >
                      <ArrowUpIcon className="size-3.5" />
                    </Button>
                    <div />
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="outline"
                      aria-label="向左"
                      disabled={Boolean(busyAction)}
                      onClick={() => void handlePtz('left')}
                    >
                      <ArrowLeftIcon className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="secondary"
                      aria-label="急停"
                      disabled={Boolean(busyAction)}
                      onClick={() => void handlePtz('stop')}
                    >
                      <SquareIcon className="size-3" />
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="outline"
                      aria-label="向右"
                      disabled={Boolean(busyAction)}
                      onClick={() => void handlePtz('right')}
                    >
                      <ArrowRightIcon className="size-3.5" />
                    </Button>
                    <div />
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="outline"
                      aria-label="向下"
                      disabled={Boolean(busyAction)}
                      onClick={() => void handlePtz('down')}
                    >
                      <ArrowDownIcon className="size-3.5" />
                    </Button>
                    <div />
                  </div>

                  <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                    {data?.presets && data.presets.length > 0 ? (
                      <div className="flex max-h-14 flex-wrap gap-1 overflow-y-auto">
                        {data.presets.slice(0, 8).map(p => (
                          <Button
                            key={p.token}
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={Boolean(busyAction)}
                            onClick={() => void handleGotoPreset(p.token)}
                          >
                            {p.name}
                          </Button>
                        ))}
                      </div>
                    ) : (
                      <span className="text-[11px] text-muted-foreground">点击右上「刷新」读取预置位</span>
                    )}

                    <form onSubmit={e => void handleSavePreset(e)} className="flex gap-1">
                      <Input
                        value={presetName}
                        onChange={e => setPresetName(e.target.value)}
                        placeholder="新预置位名"
                        className="h-7 text-xs"
                      />
                      <Button
                        type="submit"
                        size="xs"
                        variant="outline"
                        disabled={!presetName.trim() || Boolean(busyAction)}
                      >
                        <PlusIcon className="size-3" />
                        <span>保存</span>
                      </Button>
                    </form>
                  </div>
                </div>

                {/* Compact built-in device quick toggles */}
                <div className="flex flex-wrap items-center gap-1.5 border-t pt-2">
                  <Button
                    type="button"
                    size="xs"
                    variant={data?.features?.privacy ? 'destructive' : 'outline'}
                    disabled={Boolean(busyAction)}
                    onClick={() => void handleToggleFeature('privacy', !data?.features?.privacy)}
                  >
                    <EyeOffIcon className="size-3" />
                    <span>{data?.features?.privacy ? '隐私遮蔽中' : '隐私遮蔽'}</span>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant={data?.features?.autoTrack ? 'default' : 'outline'}
                    disabled={Boolean(busyAction)}
                    onClick={() => void handleToggleFeature('autoTrack', !data?.features?.autoTrack)}
                  >
                    <UserCheckIcon className="size-3" />
                    <span>{data?.features?.autoTrack ? '自动跟人:开' : '自动跟人'}</span>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant={data?.features?.led !== false ? 'secondary' : 'outline'}
                    disabled={Boolean(busyAction)}
                    onClick={() => void handleToggleFeature('led', !(data?.features?.led ?? true))}
                  >
                    <LightbulbIcon className="size-3" />
                    <span>{data?.features?.led === false ? '指示灯:关' : '指示灯:开'}</span>
                  </Button>
                </div>
              </div>

              {/* Flexible AI Vision card: internal scroll for long answers */}
              <div className="flex min-h-40 flex-1 flex-col gap-2 overflow-hidden rounded-xl border bg-card p-3 lg:min-h-0">
                <div className="flex shrink-0 items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium">
                    <SparklesIcon className="size-3.5 text-amber-500" />
                    <span>AI 看图分析</span>
                  </span>
                  <Badge variant="outline" className="text-[10px]">
                    {data?.config.visionModel || 'gemini-helium'}
                  </Badge>
                </div>

                <form onSubmit={e => void handleAnalyze(e)} className="flex shrink-0 gap-1.5">
                  <Input
                    value={analyzePrompt}
                    onChange={e => setAnalyzePrompt(e.target.value)}
                    placeholder="输入问题，留空默认综合巡检…"
                    className="h-8 text-xs"
                  />
                  <Button type="submit" size="xs" loading={busyAction === 'analyze'} className="shrink-0">
                    <SparklesIcon className="size-3.5" />
                    <span>分析</span>
                  </Button>
                </form>

                <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border bg-muted/30 p-2.5 text-xs leading-relaxed">
                  {analysisResult ? (
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                        <span>{analysisResult.model || 'Gemini'}</span>
                        <span>{formatTime(analysisResult.at)}</span>
                      </div>
                      <p className="select-text whitespace-pre-wrap">{analysisResult.text}</p>
                    </div>
                  ) : (
                    <p className="text-muted-foreground">
                      按需抓取当前高清帧进行场景、人物/物品状态识别。未点击时零模型开销。
                    </p>
                  )}
                </div>
              </div>
            </div>
          </div>
        )
      )}

      {tab === 'recordings' && (
        <div
          ref={playbackArea}
          tabIndex={-1}
          className="grid min-h-0 flex-1 gap-3 outline-none lg:grid-cols-[minmax(0,1fr)_312px] lg:overflow-hidden"
          onClick={event => {
            if (event.detail > 0 && event.target instanceof Element && event.target.closest('button:not([role="combobox"]), video')) {
              playerPanel.current?.focus({ preventScroll: true });
            }
          }}
        >
          {/* Left recording player + timeline strip */}
          <div
            ref={playerPanel}
            tabIndex={-1}
            aria-label="录像播放器"
            aria-keyshortcuts="ArrowUp ArrowDown BracketLeft BracketRight ArrowLeft ArrowRight Space KeyF KeyB"
            onPointerMove={fullscreen ? revealControls : undefined}
            onPointerDown={fullscreen ? revealControls : undefined}
            onKeyDown={fullscreen ? revealControls : undefined}
            onFocus={fullscreen ? revealControls : undefined}
            className={fullscreen
              ? `relative flex h-full w-full flex-col overflow-hidden bg-black ${showControls ? '' : 'cursor-none'}`
              : 'flex min-h-[360px] flex-col overflow-hidden rounded-xl border bg-card lg:min-h-0'}
          >
            <div className={fullscreen ? 'hidden' : 'flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2 text-xs'}>
              <div className="flex min-w-0 items-center gap-2">
                <FilmIcon className="size-3.5 shrink-0 text-primary" />
                {activeRec && activeRecMeta ? (
                  <>
                    <span className="truncate font-medium">{period && '当前片段 '}{activeRecMeta.title}</span>
                    <span className="shrink-0 text-muted-foreground">{activeRecMeta.subtitle}</span>
                    {activeRec.recordingActive ? (
                      <Badge variant="default" className="shrink-0 gap-1 px-1.5 py-0 text-[10px]">
                        <span className="size-1.5 animate-pulse rounded-full bg-current" />
                        <span>录制中</span>
                      </Badge>
                    ) : activeRec.bucket === 'raw' && activeRec.personLabel === 'person' ? (
                      <Badge variant="default" className="shrink-0 bg-emerald-600 px-1.5 py-0 text-[10px] text-white">
                        有人{activeRec.personScore ? ` ${Math.round(activeRec.personScore * 100)}%` : ''}
                      </Badge>
                    ) : activeRec.bucket === 'raw' && activeRec.personLabel === 'empty' ? (
                      <Badge variant="secondary" className="shrink-0 px-1.5 py-0 text-[10px]">
                        无人
                      </Badge>
                    ) : null}
                    {activeRec.bucket === 'raw' && activeRec.marked && (
                      <Badge className="shrink-0 bg-amber-500 px-1.5 py-0 text-[10px] text-black">
                        已标记保护
                      </Badge>
                    )}
                  </>
                ) : (
                  <span className="font-medium">196 本地 4K 原片回放</span>
                )}
              </div>
              {(activeRec || (recBucket === 'raw' && recItems.length > 0)) && (
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  {recBucket === 'raw' && recItems.length > 0 && (
                    <Button
                      type="button"
                      size="xs"
                      variant="default"
                      onClick={() => {
                        inspectOpenRef.current = true;
                        pauseBackgroundPlayback();
                        setInspectOpen(true);
                      }}
                    >
                      <ScanEyeIcon className="size-3.5" />
                      <span>检查</span>
                    </Button>
                  )}
                  {activeRec && activeRec.recordingActive && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={busyAction === 'recordings'}
                      onClick={handleRefreshActiveRecording}
                    >
                      <RefreshCwIcon className={busyAction === 'recordings' ? 'size-3.5 animate-spin' : 'size-3.5'} />
                      <span>刷新最新进度</span>
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => handleTabChange('live')}
                  >
                    <RadioIcon className="size-3.5" />
                    <span>切到实时</span>
                  </Button>
                  {activeRec && (
                    <>
                      <a
                        href={activeRec.downloadUrl}
                        download={activeRec.filename}
                        className="inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs font-medium hover:bg-accent"
                      >
                        <DownloadIcon className="size-3.5" />
                        <span>{activeRec.bucket === 'raw' ? '下载当前片段' : '下载原片'}</span>
                      </a>
                      {activeRec.bucket === 'raw' && (
                        <Button
                          type="button"
                          size="xs"
                          variant={activeRec.marked ? 'default' : 'outline'}
                          className={activeRec.marked ? 'bg-amber-500 text-black hover:bg-amber-400' : ''}
                          onClick={() => {
                            const rel = videoSlotsRef.current[activeSlotRef.current].clip?.relPath || activeRec.relPath;
                            const target = recItemsRef.current.find(i => i.relPath === rel) ?? activeRec;
                            void handleToggleMark(target);
                          }}
                        >
                          {activeRec.marked ? <BookmarkCheckIcon className="size-3.5" /> : <BookmarkIcon className="size-3.5" />}
                          <span>{activeRec.marked ? '已标记 (B)' : '标记 (B)'}</span>
                        </Button>
                      )}
                      {activeRec.bucket === 'raw' && (
                        <Button size="xs" variant="ghost" disabled={Boolean(busyAction) || activeRec.recordingActive || Boolean(activeRec.marked)}
                          className="text-muted-foreground hover:text-destructive"
                          onClick={() => requestRawDeletion([activeRec])}>
                          <Trash2Icon className="size-3.5" />
                          删除当前片段
                        </Button>
                      )}
                      {activeRec.bucket === 'raw' ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={Boolean(busyAction)}
                          onClick={() => void handleArchive(activeRec)}
                        >
                          <BookmarkCheckIcon className="size-3.5" />
                          <span>收藏当前片段</span>
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          size="xs"
                          variant="destructive"
                          disabled={Boolean(busyAction)}
                          onClick={() => setDeleteTarget(activeRec)}
                        >
                          <Trash2Icon className="size-3.5" />
                          <span>删除归档</span>
                        </Button>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>

            <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black">
              {activeRec ? (
                <>
                  {([0, 1] as const).map(slot => {
                    const isActive = slot === activeSlot;
                    const slotSrc = videoSlots[slot].src;
                    return (
                      <video
                        key={slot}
                        ref={el => {
                          slotVideoRefs.current[slot] = el;
                        }}
                        src={slotSrc || undefined}
                        muted={isActive && !inspectOpen ? muted : true}
                        preload="auto"
                        playsInline
                        aria-hidden={!isActive}
                        tabIndex={isActive ? undefined : -1}
                        onPlay={e => {
                          if (inspectOpenRef.current) {
                            e.currentTarget.pause();
                            e.currentTarget.muted = true;
                            setPaused(true);
                            return;
                          }
                          if (slot !== activeSlotRef.current) return;
                          setPaused(false);
                        }}
                        onPause={() => {
                          if (slot !== activeSlotRef.current) return;
                          setPaused(true);
                        }}
                        onTimeUpdate={e => {
                          if (slot !== activeSlotRef.current) return;
                          const v = e.currentTarget;
                          if (v.seeking || pendingSeekRef.current !== null || v.readyState < 2) return;
                          logicalClipTimeRef.current = v.currentTime;
                          setElapsed(Math.floor(v.currentTime));
                        }}
                        onLoadStart={() => {
                          slotLoadedSrcRef.current[slot] = '';
                          if (slot !== activeSlotRef.current) return;
                          setRecStatus('loading');
                          setElapsed(Math.floor(seekOffset.current));
                          setSavedDuration(0);
                          setPaused(true);
                        }}
                        onDurationChange={e => {
                          if (slot !== activeSlotRef.current) return;
                          if (activeRec.bucket === 'saved' && Number.isFinite(e.currentTarget.duration)) {
                            setSavedDuration(Math.ceil(e.currentTarget.duration));
                          }
                        }}
                        onLoadedMetadata={e => {
                          if (slot !== activeSlotRef.current) return;
                          const video = e.currentTarget;
                          video.muted = inspectOpenRef.current ? true : mutedRef.current;
                          video.playbackRate = playbackRate;
                          const maxSafe = Number.isFinite(video.duration) && video.duration > 0.5
                            ? Math.max(0, video.duration - 0.5)
                            : seekOffset.current;
                          const targetSec = Math.min(seekOffset.current, maxSafe);
                          seekOffset.current = 0;
                          if (targetSec > 0) {
                            pendingSeekRef.current = targetSec;
                            logicalClipTimeRef.current = targetSec;
                            video.currentTime = targetSec;
                          }
                        }}
                        onLoadedData={event => {
                          const video = event.currentTarget;
                          const expectedSrc = videoSlotsRef.current[slot].src;
                          if (expectedSrc && video.getAttribute('src') === expectedSrc && video.readyState >= 2) {
                            slotLoadedSrcRef.current[slot] = expectedSrc;
                          }
                        }}
                        onSeeked={event => {
                          if (slot !== activeSlotRef.current) return;
                          pendingSeekRef.current = null;
                          const video = event.currentTarget;
                          logicalClipTimeRef.current = video.currentTime;
                          setElapsed(Math.floor(video.currentTime));
                        }}
                        onCanPlay={event => {
                          const video = event.currentTarget;
                          const expectedSrc = videoSlotsRef.current[slot].src;
                          if (expectedSrc && video.getAttribute('src') === expectedSrc && video.readyState >= 2) {
                            slotLoadedSrcRef.current[slot] = expectedSrc;
                          }
                          if (slot !== activeSlotRef.current) return;
                          video.muted = inspectOpenRef.current ? true : mutedRef.current;
                          setRecStatus('playing');
                          if (inspectOpenRef.current) {
                            video.pause();
                            setPaused(true);
                            return;
                          }
                          // Consume once per source: buffering must not undo a manual pause.
                          if (!playOnReady.current) return;
                          playOnReady.current = false;
                          void attemptPlay(video, slot);
                        }}
                        onPlaying={() => {
                          if (inspectOpenRef.current || slot !== activeSlotRef.current) return;
                          setRecStatus('playing');
                        }}
                        onError={() => {
                          if (slot !== activeSlotRef.current) {
                            standbyFailedRef.current = true;
                            return;
                          }
                          setRecStatus('error');
                        }}
                        onEnded={() => {
                          if (inspectOpenRef.current || slot !== activeSlotRef.current) return;
                          if (recBucket === 'raw' && nextClip) {
                            selectRecording(nextClip);
                          }
                        }}
                        className={`absolute inset-0 h-full w-full ${fullscreen && !fitFrame ? 'object-cover' : 'object-contain'} ${isActive ? 'z-[1] opacity-100' : 'pointer-events-none z-0 opacity-0'}`}
                      />
                    );
                  })}
                  {paused && recStatus === 'playing' && (
                    <span
                      role="img"
                      aria-label="已暂停"
                      className="pointer-events-none absolute left-1/2 top-1/2 z-10 flex size-16 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-white/30 bg-black/60 text-white shadow-lg"
                    >
                      <PauseIcon className="size-8 fill-current" />
                    </span>
                  )}
                  {recStatus === 'loading' && (
                    <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-black/35">
                      <div className="inline-flex items-center gap-2 rounded-lg bg-black/75 px-3 py-1.5 text-xs text-white">
                        <Spinner className="size-3.5" />
                        <span>
                          {activeRec.recordingActive
                            ? '正在索引当前录制片段的已写入画面…'
                            : '正在加载 4K 回放片段…'}
                        </span>
                      </div>
                    </div>
                  )}
                  {recStatus === 'error' && (
                    <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2.5 bg-black/75 p-4 text-center text-xs text-white">
                      <div className="inline-flex items-center gap-1.5 font-medium text-red-300">
                        <AlertCircleIcon className="size-4" />
                        <span>无法在浏览器中直接播放该片段，请重试或下载到本地播放</span>
                      </div>
                      <div className="flex flex-wrap items-center justify-center gap-2">
                        <Button
                          type="button"
                          size="xs"
                          variant="secondary"
                          onClick={handleRefreshActiveRecording}
                        >
                          重试加载
                        </Button>
                        <a
                          href={activeRec.downloadUrl}
                          download={activeRec.filename}
                          className="inline-flex h-7 items-center gap-1 rounded-md border border-white/30 px-2.5 text-xs font-medium text-white hover:bg-white/15"
                        >
                          <DownloadIcon className="size-3.5" />
                          <span>{activeRec.bucket === 'raw' ? '下载当前片段' : '下载原片'}</span>
                        </a>
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <span className="text-sm text-muted-foreground">
                  {busyAction === 'recordings' ? '正在加载录像…' : '暂无录像'}
                </span>
              )}
            </div>

            {activeRec && (
              <div
                className={fullscreen
                  ? `absolute inset-x-0 bottom-0 z-10 flex max-h-full flex-col gap-2 overflow-y-auto bg-card/90 px-3 py-2 transition-opacity ${showControls || preview !== null ? 'opacity-100' : 'pointer-events-none opacity-0'}`
                  : 'flex shrink-0 flex-col gap-2 border-t bg-card px-3 py-2'}
              >
                {(period || activeRec.bucket === 'saved') && (
                  <div className="flex flex-col gap-1 text-xs tabular-nums">
                    <div className="flex flex-wrap items-center gap-2">
                      <Button size="xs" title="空格 播放/暂停" onClick={togglePlayback}>{paused ? '播放' : '暂停'}</Button>
                      <strong className="text-primary">{playbackClock(preview ?? (period ? position : elapsed))}</strong>
                      <span className="flex-1 truncate text-muted-foreground">拖动进度 · ↑/↓ 切片段 · ←/→ ±10s · F 全屏</span>
                      <Button size="xs" variant="ghost" onClick={() => setMuted(v => !v)}>{muted ? '取消静音' : '静音'}</Button>
                      {fullscreen && (
                        <Button size="xs" variant="ghost" onClick={() => setFitFrame(v => !v)}>
                          {fitFrame ? '铺满屏幕' : '完整画面'}
                        </Button>
                      )}
                      {document.fullscreenEnabled && (
                        <Button size="xs" variant="ghost" title="快捷键 F 切换全屏" onClick={togglePlaybackFullscreen}>{fullscreen ? '退出全屏' : '切换全屏'}</Button>
                      )}
                    </div>
                    <input type="range" aria-label="整个时段进度" className="h-6 w-full cursor-pointer accent-primary"
                      min={period?.start ?? 0} max={period ? period.end - 1 : savedDuration} step={1} value={preview ?? (period ? position : elapsed)}
                      aria-valuetext={playbackClock(preview ?? (period ? position : elapsed))}
                      onChange={e => {
                        const val = e.currentTarget.valueAsNumber;
                        previewRef.current = val;
                        setPreview(val);
                      }}
                      onPointerUp={e => {
                        const val = previewRef.current ?? e.currentTarget.valueAsNumber;
                        seekPeriod(val);
                        e.currentTarget.blur();
                      }}
                      onPointerCancel={() => {
                        previewRef.current = null;
                        setPreview(null);
                      }}
                      onKeyUp={e => { if (previewRef.current !== null) seekPeriod(e.currentTarget.valueAsNumber); }}
                      onBlur={() => {
                        previewRef.current = null;
                        setPreview(null);
                      }}
                    />
                    <div className="flex justify-between text-muted-foreground">
                      <span>{playbackClock(period?.start ?? 0)}</span>
                      {period && <span>共 {Math.max(1, Math.round((period.end - period.start) / 60))} 分钟 · 自动跳过空档</span>}
                      <span>{playbackClock(period?.end ?? savedDuration)}</span>
                    </div>
                  </div>
                )}
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-1">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={!earlierRec}
                      onClick={() => earlierRec && selectRecording(earlierRec)}
                    >
                      <ChevronLeftIcon className="size-3.5" />
                      <span>{period ? '上一时段' : '上一个'}</span>
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => seekRecordingBy(-10)}
                    >
                      -10s
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => seekRecordingBy(10)}
                    >
                      +10s
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={!newerRec}
                      onClick={() => newerRec && selectRecording(newerRec)}
                    >
                      <span>{period ? '下一时段' : '下一个'}</span>
                      <ChevronRightIcon className="size-3.5" />
                    </Button>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <div className="inline-flex items-center rounded-md bg-muted p-0.5">
                      {([0.5, 1, 2, 4] as const).map(rate => (
                        <Button
                          key={rate}
                          type="button"
                          size="xs"
                          variant={playbackRate === rate ? 'default' : 'ghost'}
                          onClick={() => setPlaybackRate(rate)}
                        >
                          {rate}×
                        </Button>
                      ))}
                    </div>
                  </div>
                </div>

              </div>
            )}
          </div>

          {/* Right scrollable segment timeline */}
          <div className="flex min-h-64 flex-col overflow-hidden rounded-xl border bg-card lg:min-h-0">
            <div className="flex shrink-0 flex-col gap-2 border-b p-2.5">
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  size="xs"
                  className="flex-1"
                  variant={recBucket === 'raw' ? 'default' : 'outline'}
                  onClick={() => {
                    setRecBucket('raw');
                    void loadRecordings('raw', recDate);
                  }}
                >
                  按时间回看
                </Button>
                <Button
                  type="button"
                  size="xs"
                  className="flex-1"
                  variant={recBucket === 'saved' ? 'default' : 'outline'}
                  onClick={() => {
                    setRecBucket('saved');
                    void loadRecordings('saved', recDate);
                  }}
                >
                  我的收藏
                </Button>
              </div>
              {recBucket === 'raw' && recordingDates.length > 0 && (
                <div className="flex min-w-0 items-center gap-1.5">
                  <Button type="button" size="icon" variant="outline" className="size-9 sm:size-9"
                    aria-label="上一个录像日期" disabled={!olderDate}
                    title={olderDate ? formatRecordingDate(olderDate) : '已是最早录像'}
                    onClick={() => changeRecordingDate(olderDate)}>
                    <ChevronLeftIcon />
                  </Button>
                  <SelectField
                    aria-label="回看日期"
                    icon={<CalendarDaysIcon aria-hidden="true" className="size-4 text-muted-foreground" />}
                    className="h-9 flex-1 text-center text-sm font-medium tabular-nums sm:text-sm"
                    value={recDate}
                    onValueChange={changeRecordingDate}
                  >
                    {dateIndex < 0 && <SelectItem value={recDate} disabled>选择录像日期</SelectItem>}
                    {recordingDates.map(date => (
                      <SelectItem key={date} value={date} className="min-h-9 cursor-pointer rounded-md tabular-nums sm:min-h-9">
                        {formatRecordingDate(date)}
                      </SelectItem>
                    ))}
                  </SelectField>
                  <Button type="button" size="icon" variant="outline" className="size-9 sm:size-9"
                    aria-label="下一个录像日期" disabled={!newerDate}
                    title={newerDate ? formatRecordingDate(newerDate) : '已是最新录像'}
                    onClick={() => changeRecordingDate(newerDate)}>
                    <ChevronRightIcon />
                  </Button>
                </div>
              )}
              {recBucket === 'raw' && (
                <div className="flex items-center gap-2">
                  <Input type="time" aria-label="回看时间" value={jumpTime} onChange={e => setJumpTime(e.target.value)} />
                  <Button size="sm" disabled={!jumpTime || !recItems.length} onClick={() => {
                    const [h, m] = jumpTime.split(':').map(Number);
                    const second = h! * 3600 + m! * 60;
                    const hit = locateRecording(recItems, second, segmentSeconds);
                    if (!hit) return notify('err', '当天此后没有录像');
                    if (startSecond(hit.clip) > second + 5) notify('ok', '该时间没有录像，已跳至下一段');
                    selectRecording(hit.clip, true, hit.offset);
                  }}>跳转</Button>
                </div>
              )}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              {periods.length === 0 ? (
                <div className="py-8 text-center text-xs text-muted-foreground">暂无录像</div>
              ) : (
                <div className="flex flex-col gap-1">
                  {recBucket === 'raw' && (
                    <div className="flex items-center justify-between gap-2 px-2 py-1 text-xs text-muted-foreground">
                      <span>{periods.length} 个时段 · 当日留存 {formatBytes(dayBytes)}</span>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={Boolean(busyAction) || cleanableDayCount === 0}
                        className="h-6 px-1.5 text-[11px] text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                        title={cleanableDayCount > 0 ? `一键清理 ${recDate} 的 ${cleanableDayCount} 个未标记片段` : '当前日期无可清理的未标记片段'}
                        onClick={() => requestPruneUnmarkedDay(recDate, recItems)}
                      >
                        <Trash2Icon className="size-3" />
                        <span>清理未标记</span>
                      </Button>
                    </div>
                  )}
                  {periods.map(({ first, last, clips, start, end }, index) => {
                    const saved = first.bucket === 'saved';
                    const markedInPeriod = saved ? 0 : clips.filter(c => c.marked).length;
                    const title = saved ? formatSegmentRange(first, segmentSeconds).title
                      : `${formatClockMin(Math.floor(start / 60))} – ${last.recordingActive ? '现在' : formatClockMin(end / 60)}`;
                    return (
                      <div key={first.relPath} className={`flex items-center rounded-lg ${index === periodIndex ? 'bg-secondary' : 'hover:bg-muted/60'}`}>
                        <Button type="button" variant="ghost" className="min-w-0 flex-1 justify-between gap-2 px-2 tabular-nums"
                          onClick={() => selectRecording(first)}>
                          <PlayIcon className="size-3 shrink-0 text-primary" />
                          <span className="flex-1 truncate text-left">{title}</span>
                          {markedInPeriod > 0 && (
                            <Badge className="shrink-0 bg-amber-500 px-1 py-0 text-[10px] text-black">
                              标 {markedInPeriod}
                            </Badge>
                          )}
                          <span className="text-xs text-muted-foreground">
                            {saved ? formatBytes(first.sizeBytes) : `${Math.max(1, Math.round((end - start) / 60))} 分钟`}
                          </span>
                        </Button>
                        <Button type="button" size="icon-sm" variant="ghost" disabled={Boolean(busyAction)}
                          className="mr-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                          aria-label={`删除${saved ? '收藏' : '时段'} ${title}`} title={saved ? '删除收藏' : '删除此时段'}
                          onClick={() => saved ? setDeleteTarget(first) : requestRawDeletion(clips)}>
                          <Trash2Icon className="size-3.5" />
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {tab === 'greeter' && (
        <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1fr)_320px] lg:overflow-hidden">
          <input
            ref={uploadInputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            className="hidden"
            onChange={e => void handleUploadRefFile(e)}
          />

          {/* Left: enrolled people & reference thumbnails */}
          <div className="flex min-h-64 flex-col gap-2.5 overflow-y-auto pr-0.5 lg:min-h-0">
            <div className="grid gap-2.5 sm:grid-cols-2">
              {(data?.greeter?.people ?? []).map(person => (
                <div key={person.id} className="flex flex-col gap-2.5 rounded-xl border bg-card p-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-sm font-medium">{person.name}</span>
                      <Badge variant="outline" className="text-[10px]">
                        {person.role === 'owner' ? '老板' : '家人'}
                      </Badge>
                      <Badge variant={person.greetedToday ? 'secondary' : 'default'} className="text-[10px]">
                        {person.greetedToday ? '今日已问候' : '待问候'}
                      </Badge>
                      {(person.presenceHosts?.length ?? 0) > 0 && (
                        <Badge
                          variant={person.presenceState === 'online' ? 'secondary' : 'outline'}
                          className="text-[10px]"
                        >
                          {person.presenceState === 'online'
                            ? '手机在线'
                            : person.presenceState === 'offline'
                              ? '手机已离家'
                              : '手机待探测'}
                        </Badge>
                      )}
                    </div>
                    <Button
                      type="button"
                      size="xs"
                      variant={person.enabled ? 'secondary' : 'ghost'}
                      disabled={Boolean(busyAction)}
                      onClick={() => void handleTogglePersonEnabled(person)}
                    >
                      {person.enabled ? '已启用' : '已停用'}
                    </Button>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {person.refs.length === 0 ? (
                      <div className="flex h-16 w-full items-center justify-center rounded-lg border border-dashed text-xs text-muted-foreground">
                        尚未录入参考照（至少 1 张，最多 3 张）
                      </div>
                    ) : (
                      person.refs.map(ref => (
                        <div key={ref.filename} className="group relative h-16 w-20 overflow-hidden rounded-lg border bg-muted">
                          <img
                            src={ref.thumbUrl}
                            alt={`${person.name} 参考照`}
                            className="h-full w-full object-cover"
                          />
                          {ref.faceDetected !== undefined && (
                            <span
                              className={`absolute bottom-0.5 left-0.5 rounded px-1 py-0.5 text-[9px] leading-none font-medium text-white ${
                                ref.faceDetected ? 'bg-emerald-600/90' : 'bg-amber-600/90'
                              }`}
                            >
                              {ref.faceDetected ? '已建特征' : '未检出脸'}
                            </span>
                          )}
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="destructive"
                            aria-label={`删除 ${person.name} 参考照`}
                            className="absolute top-0.5 right-0.5 size-5 opacity-90"
                            disabled={Boolean(busyAction)}
                            onClick={() => void handleDeleteRef(person.id, ref.filename)}
                          >
                            <Trash2Icon className="size-3" />
                          </Button>
                        </div>
                      ))
                    )}
                  </div>

                  <div className="flex flex-col gap-1.5 border-t pt-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Input
                        value={presenceDrafts[person.id] ?? (person.presenceHosts ?? []).join(', ')}
                        onChange={e => setPresenceDrafts(prev => ({ ...prev, [person.id]: e.target.value }))}
                        placeholder="手机 IP 或 MAC（如 192.168.31.x）"
                        className="h-7 min-w-0 flex-1 text-[11px]"
                      />
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={Boolean(busyAction)}
                        loading={busyAction === `greeter:presence:${person.id}`}
                        onClick={() => void handleSavePersonPresence(person)}
                      >
                        保存手机
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={Boolean(busyAction)}
                        loading={busyAction === `greeter:scan:${person.id}`}
                        onClick={() => void handleScanLanNeighbors(person.id)}
                      >
                        <WifiIcon className="size-3" />
                        <span>扫描局域网</span>
                      </Button>
                    </div>
                    {lanScanned && activePresencePersonId === person.id && (
                      <div className="flex max-h-32 flex-wrap gap-1 overflow-y-auto rounded-lg bg-muted/50 p-1.5 text-[10px]">
                        {lanNeighbors.length === 0 ? (
                          <span className="text-muted-foreground">未发现活跃局域网设备</span>
                        ) : (
                          lanNeighbors.map(item => {
                            const isLive = item.state === 'REACHABLE' || item.state === 'DELAY';
                            return (
                              <Button
                                key={`${item.ip}-${item.mac}`}
                                type="button"
                                size="xs"
                                variant="outline"
                                className="h-5 gap-1 px-1.5 text-[10px]"
                                onClick={() => handlePickLanHost(person.id, item.ip, item.mac)}
                              >
                                <span
                                  className={`size-1.5 rounded-full ${isLive ? 'bg-emerald-500' : 'bg-muted-foreground/50'}`}
                                />
                                <span>
                                  {item.ip}
                                  {item.mac ? ` (${item.mac.slice(-8)})` : ''}
                                </span>
                              </Button>
                            );
                          })
                        )}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-1.5 border-t pt-2 text-[11px] text-muted-foreground">
                    <span>
                      上次问候：{person.lastGreetedAt ? formatTime(person.lastGreetedAt) : '暂无'}
                    </span>
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={!selectedCam || person.refs.length >= 3 || Boolean(busyAction)}
                        onClick={() => void handleEnrollCurrent(person.id)}
                      >
                        <CameraIcon className="size-3" />
                        <span>抓拍录入</span>
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={person.refs.length >= 3 || Boolean(busyAction)}
                        onClick={() => handleTriggerUploadRef(person.id)}
                      >
                        <UploadIcon className="size-3" />
                        <span>上传</span>
                      </Button>
                    </div>
                  </div>
                </div>
              ))}
            </div>

            <form
              onSubmit={e => void handleAddPerson(e)}
              className="flex flex-wrap items-center gap-2 rounded-xl border bg-card px-3 py-2"
            >
              <span className="text-xs font-medium text-muted-foreground">新增人物</span>
              <Input
                value={newPersonId}
                onChange={e => setNewPersonId(e.target.value)}
                placeholder="英文 ID（如 friend）"
                className="h-7 w-36 text-xs"
              />
              <Input
                value={newPersonName}
                onChange={e => setNewPersonName(e.target.value)}
                placeholder="称呼（如 小明）"
                className="h-7 w-36 text-xs"
              />
              <Button
                type="submit"
                size="xs"
                variant="outline"
                disabled={!newPersonId.trim() || !newPersonName.trim() || Boolean(busyAction)}
              >
                <PlusIcon className="size-3" />
                <span>添加</span>
              </Button>
            </form>
          </div>

          {/* Right: Greeter policy & live test */}
          <div className="flex min-h-0 flex-col gap-2.5 lg:overflow-hidden">
            <form onSubmit={e => void handleSaveGreeterConfig(e)} className="flex shrink-0 flex-col gap-2 rounded-xl border bg-card p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <SmileIcon className="size-3.5 text-amber-500" />
                  <span>纯本地迎宾策略</span>
                </span>
                <label className="flex items-center gap-1.5">
                  <Checkbox checked={grEnabled} onCheckedChange={v => setGrEnabled(Boolean(v))} />
                  <span>开启自动迎宾</span>
                </label>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg bg-emerald-500/10 px-2 py-1.5 text-[11px] text-emerald-700 dark:text-emerald-400">
                <span className="inline-flex items-center gap-1 font-medium">
                  <ShieldCheckIcon className="size-3.5 shrink-0" />
                  <span>纯本地离线人脸识别 · 画面绝不出网</span>
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant={data?.greeter?.faceModels?.ready ? 'ghost' : 'outline'}
                  className="h-6 px-2 text-[10px]"
                  loading={busyAction === 'greeter:download-models'}
                  disabled={Boolean(busyAction)}
                  onClick={() => void handleDownloadFaceModels()}
                >
                  {data?.greeter?.faceModels?.ready
                    ? `模型就绪 (${formatBytes(data.greeter.faceModels.totalSizeBytes)})`
                    : '下载本地人脸模型 (~16MB)'}
                </Button>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <div className="grid gap-1">
                  <Label htmlFor="gr-qs" className="text-[11px]">静默开始</Label>
                  <Input id="gr-qs" value={grQuietStart} onChange={e => setGrQuietStart(e.target.value)} className="h-7 text-xs" />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="gr-qe" className="text-[11px]">静默结束</Label>
                  <Input id="gr-qe" value={grQuietEnd} onChange={e => setGrQuietEnd(e.target.value)} className="h-7 text-xs" />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="gr-away" className="text-[11px]">离开重置(分)</Label>
                  <Input id="gr-away" value={grAwayMin} onChange={e => setGrAwayMin(e.target.value)} className="h-7 text-xs" />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="gr-sim" className="text-[11px]">人脸相似度阈值</Label>
                  <Input
                    id="gr-sim"
                    value={grMinSim}
                    onChange={e => setGrMinSim(e.target.value)}
                    placeholder="0.36"
                    className="h-7 text-xs"
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                <label className="flex items-center gap-1.5">
                  <Checkbox checked={grXiaoai} onCheckedChange={v => setGrXiaoai(Boolean(v))} />
                  <span>小爱音箱语音</span>
                </label>
                <label className="flex items-center gap-1.5">
                  <Checkbox checked={grCs80} onCheckedChange={v => setGrCs80(Boolean(v))} />
                  <span>CS80 副屏表情</span>
                </label>
              </div>
              <Button type="submit" size="xs" variant="outline" loading={busyAction === 'greeter:config'}>
                保存迎宾策略
              </Button>
            </form>

            <div className="flex min-h-36 flex-1 flex-col gap-2 overflow-hidden rounded-xl border bg-card p-3 lg:min-h-0">
              <div className="flex shrink-0 items-center justify-between">
                <span className="text-xs font-medium">测试与最近迎宾记录</span>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={Boolean(busyAction)}
                  onClick={() => void handleRearmGreeter()}
                >
                  <RotateCcwIcon className="size-3" />
                  <span>重置今日</span>
                </Button>
              </div>

              <Button
                type="button"
                size="sm"
                className="shrink-0"
                disabled={!selectedCam}
                loading={busyAction === 'greeter:test'}
                onClick={() => void handleTestGreeter()}
              >
                <SparklesIcon className="size-3.5" />
                <span>立即测试认人并打招呼</span>
              </Button>

              <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border bg-muted/30 p-2.5 text-xs leading-relaxed">
                {data?.greeter?.lastEvent ? (
                  <div className="flex flex-col gap-1">
                    <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                      <span>
                        {data.greeter.lastEvent.mode === 'test' ? '手动测试' : '自动触发'}
                        {data.greeter.lastEvent.localOnly || data.greeter.lastEvent.recognitionModel === 'local-buffalo-s'
                          ? ` · 纯本地人脸识别${data.greeter.lastEvent.latencyMs ? ` (${data.greeter.lastEvent.latencyMs}ms)` : ''}`
                          : data.greeter.lastEvent.recognitionModel
                            ? ` · ${data.greeter.lastEvent.recognitionModel}`
                            : ''}
                      </span>
                      <span>{formatTime(data.greeter.lastEvent.at)}</span>
                    </div>
                    {data.greeter.lastEvent.privacyBlocked ? (
                      <p className="font-medium text-amber-600">
                        本地隐私门禁已拦截本次画面（{data.greeter.lastEvent.blockedLabels?.join(', ') || data.greeter.lastEvent.reason || 'blocked'}），未上传云端
                      </p>
                    ) : data.greeter.lastEvent.greeting ? (
                      <p className="font-medium">“{data.greeter.lastEvent.greeting}”</p>
                    ) : (
                      <p className="text-muted-foreground">
                        {data.greeter.lastEvent.faceCount
                          ? `检测到 ${data.greeter.lastEvent.faceCount} 张人脸，未命中已录入人员`
                          : '未检测到匹配人脸'}
                      </p>
                    )}
                    {data.greeter.lastEvent.matched && data.greeter.lastEvent.matched.length > 0 ? (
                      <p className="text-[11px] text-muted-foreground">
                        命中：{data.greeter.lastEvent.matched.map(m => `${m.id}(${Math.round(m.confidence * 100)}%)`).join('、')}
                      </p>
                    ) : (
                      data.greeter.lastEvent.scores &&
                      Object.keys(data.greeter.lastEvent.scores).length > 0 && (
                        <p className="text-[11px] text-muted-foreground">
                          本地相似度：
                          {Object.entries(data.greeter.lastEvent.scores)
                            .map(([id, score]) => {
                              const label = data.greeter?.people?.find(p => p.id === id)?.name || id;
                              return `${label} ${Math.round(Number(score) * 100)}%`;
                            })
                            .join(' · ')}
                        </p>
                      )
                    )}
                  </div>
                ) : (
                  <p className="text-muted-foreground">
                    录入自己与郭蛋蛋的正面/半侧面照片后，全程在 196 本地用 SCRFD + ArcFace 离线认人（零图片出网），每天首次出现或离开 ≥2 小时回来时自动通过小爱音箱与 CS80 副屏打招呼。
                  </p>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {tab === 'config' && (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="grid items-start gap-3 lg:grid-cols-2">
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">摄像头连接参数</CardTitle>
                <CardDescription className="text-xs">
                  密码仅安全保存在 196 本地配置文件中；修改时留空即保留原密码。
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form onSubmit={e => void handleSaveCamera(e)} className="grid gap-2.5">
                  <div className="grid grid-cols-2 gap-2">
                    <div className="grid gap-1">
                      <Label htmlFor="cam-id" className="text-xs">摄像头 ID</Label>
                      <Input id="cam-id" value={camFormId} onChange={e => setCamFormId(e.target.value)} required />
                    </div>
                    <div className="grid gap-1">
                      <Label htmlFor="cam-name" className="text-xs">显示名称</Label>
                      <Input id="cam-name" value={camFormName} onChange={e => setCamFormName(e.target.value)} required />
                    </div>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <div className="grid gap-1">
                      <Label htmlFor="cam-host" className="text-xs">局域网 IP</Label>
                      <Input id="cam-host" value={camFormHost} onChange={e => setCamFormHost(e.target.value)} required />
                    </div>
                    <div className="grid gap-1">
                      <Label htmlFor="cam-rtsp" className="text-xs">RTSP 端口</Label>
                      <Input id="cam-rtsp" value={camFormRtspPort} onChange={e => setCamFormRtspPort(e.target.value)} />
                    </div>
                    <div className="grid gap-1">
                      <Label htmlFor="cam-onvif" className="text-xs">ONVIF 端口</Label>
                      <Input id="cam-onvif" value={camFormOnvifPort} onChange={e => setCamFormOnvifPort(e.target.value)} />
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="grid gap-1">
                      <Label htmlFor="cam-user" className="text-xs">用户名</Label>
                      <Input id="cam-user" value={camFormUser} onChange={e => setCamFormUser(e.target.value)} />
                    </div>
                    <div className="grid gap-1">
                      <Label htmlFor="cam-pass" className="text-xs">
                        本地密码{selectedCam?.hasPassword ? '（已设置，留空不改）' : ''}
                      </Label>
                      <Input
                        id="cam-pass"
                        type="password"
                        value={camFormPass}
                        onChange={e => setCamFormPass(e.target.value)}
                        placeholder={selectedCam?.hasPassword ? '••••••••' : '输入摄像头本地密码'}
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-4 text-xs">
                    <label className="flex items-center gap-1.5">
                      <Checkbox checked={camFormEnabled} onCheckedChange={v => setCamFormEnabled(Boolean(v))} />
                      <span>启用接入</span>
                    </label>
                    <label className="flex items-center gap-1.5">
                      <Checkbox checked={camFormRecord} onCheckedChange={v => setCamFormRecord(Boolean(v))} />
                      <span>7×24 录制 4K 原片</span>
                    </label>
                  </div>
                  <Button type="submit" size="sm" loading={busyAction === 'save-cam'}>
                    保存摄像头配置
                  </Button>
                </form>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <CardTitle className="text-sm">196 存储配额与 AI 分析模型</CardTitle>
                  <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                    <span>{cfgPreserveRecordings ? '自动清理已暂停' : '按配额自动清理'}</span>
                    <Switch
                      checked={!cfgPreserveRecordings}
                      disabled={Boolean(busyAction)}
                      onCheckedChange={checked => void handleToggleAutoCleanup(Boolean(checked))}
                      aria-label="开关按配额自动清理"
                    />
                  </label>
                </div>
                <CardDescription className="text-xs">
                  {cfgPreserveRecordings
                    ? '保留旧录像不被配额覆盖；按 B 标记保护的片段禁止删除，仅在磁盘余量不足时从旧到新清理未标记片段。'
                    : '超过配额或磁盘余量不足时从旧到新清理未标记原片，已标记片段与收藏永不自动删除。'}
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form onSubmit={e => void handleSaveGlobalConfig(e)} className="grid gap-2.5">
                  <div className="grid gap-1">
                    <Label htmlFor="cfg-storage" className="text-xs">196 存储目录</Label>
                    <Input id="cfg-storage" value={cfgStorageDir} onChange={e => setCfgStorageDir(e.target.value)} />
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <div className="grid gap-1">
                      <Label htmlFor="cfg-max-gb" className="text-xs">配额上限 (GB)</Label>
                      <Input disabled={cfgPreserveRecordings} id="cfg-max-gb" value={cfgMaxGb} onChange={e => setCfgMaxGb(e.target.value)} />
                    </div>
                    <div className="grid gap-1">
                      <Label htmlFor="cfg-free-gb" className="text-xs">保留余量 (GB)</Label>
                      <Input id="cfg-free-gb" value={cfgMinFreeGb} onChange={e => setCfgMinFreeGb(e.target.value)} />
                    </div>
                    <div className="grid gap-1">
                      <Label htmlFor="cfg-seg-min" className="text-xs">分片时长 (分钟)</Label>
                      <Input id="cfg-seg-min" value={cfgSegMin} onChange={e => setCfgSegMin(e.target.value)} />
                    </div>
                  </div>
                  <div className="grid gap-1">
                    <Label htmlFor="cfg-model" className="text-xs">视觉分析模型</Label>
                    <Input id="cfg-model" value={cfgVisionModel} onChange={e => setCfgVisionModel(e.target.value)} />
                  </div>
                  <Button type="submit" size="sm" variant="outline" loading={busyAction === 'save-global'}>
                    保存存储与模型配置
                  </Button>
                </form>
              </CardContent>
            </Card>

            <Card className="lg:col-span-2">
              <CardHeader className="pb-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <CardTitle className="inline-flex items-center gap-1.5 text-sm">
                    <AlertTriangleIcon className="size-4 text-amber-500" />
                    <span>存储接近不可用告警</span>
                  </CardTitle>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge
                      variant={
                        data?.storageAlert?.health.level === 'critical'
                          ? 'destructive'
                          : data?.storageAlert?.health.level === 'warn'
                            ? 'secondary'
                            : 'default'
                      }
                      className="text-[10px]"
                    >
                      {data?.storageAlert?.health.level === 'critical'
                        ? '当前：严重告警'
                        : data?.storageAlert?.health.level === 'warn'
                          ? '当前：预警'
                          : '当前：健康'}
                    </Badge>
                    {data?.storageAlert?.health.metrics && (
                      <Badge variant="outline" className="text-[10px]">
                        受保护 {data.storageAlert.health.metrics.protectedGb.toFixed(1)} GB ({data.storageAlert.health.metrics.protectedPct}%) · 缓冲余 {data.storageAlert.health.metrics.rollingHeadroomGb.toFixed(1)} GB
                      </Badge>
                    )}
                    {Boolean(data?.storageAlert?.state.alertCount) && (
                      <Badge variant="secondary" className="text-[10px]">
                        累计告警 {data?.storageAlert?.state.alertCount} 次
                      </Badge>
                    )}
                  </div>
                </div>
                <CardDescription className="text-xs">
                  后台每 2 分钟零 Token 巡检：覆盖磁盘余量逼近保留底线、录像暂停/守护异常、以及已标记与收藏片段挤占配额缓冲；推送渠道可按需配置（默认微信优先，受限时自动兜底 Telegram 私聊）。
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form onSubmit={e => void handleSaveStorageAlert(e)} className="flex flex-col gap-3">
                  <div className="grid gap-2.5 text-xs sm:grid-cols-2 lg:grid-cols-4">
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox checked={saEnabled} onCheckedChange={v => setSaEnabled(Boolean(v))} />
                      <span>开启自动巡检告警</span>
                    </label>
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox checked={saNotifyRecovery} onCheckedChange={v => setSaNotifyRecovery(Boolean(v))} />
                      <span>恢复正常时推送通知</span>
                    </label>
                    <div className="flex items-center gap-2 rounded-lg border px-2.5 py-1.5 sm:col-span-2">
                      <Label className="shrink-0 text-xs">推送渠道</Label>
                      <SelectField
                        aria-label="存储告警推送渠道"
                        className="h-7 flex-1 text-xs"
                        value={saDeliveryChannel}
                        onValueChange={val => setSaDeliveryChannel((val as 'wechat_first' | 'telegram_only' | 'both') || 'wechat_first')}
                      >
                        <SelectItem value="wechat_first">微信优先（受限时自动兜底 Telegram）</SelectItem>
                        <SelectItem value="telegram_only">仅 Telegram 私聊</SelectItem>
                        <SelectItem value="both">微信 + Telegram 私聊双发</SelectItem>
                      </SelectField>
                    </div>
                    <div className="flex items-center gap-2 rounded-lg border px-2.5 py-1.5">
                      <Label htmlFor="sa-warn-buf" className="shrink-0 text-xs">预警余量(+GB)</Label>
                      <Input
                        id="sa-warn-buf"
                        value={saWarnFreeBufGb}
                        onChange={e => setSaWarnFreeBufGb(e.target.value)}
                        className="h-7 text-xs"
                      />
                    </div>
                    <div className="flex items-center gap-2 rounded-lg border px-2.5 py-1.5">
                      <Label htmlFor="sa-crit-buf" className="shrink-0 text-xs">严重余量(+GB)</Label>
                      <Input
                        id="sa-crit-buf"
                        value={saCritFreeBufGb}
                        onChange={e => setSaCritFreeBufGb(e.target.value)}
                        className="h-7 text-xs"
                      />
                    </div>
                    <div className="flex items-center gap-2 rounded-lg border px-2.5 py-1.5">
                      <Label htmlFor="sa-prot-warn" className="shrink-0 text-xs">受保护预警(%)</Label>
                      <Input
                        id="sa-prot-warn"
                        value={saProtWarnPct}
                        onChange={e => setSaProtWarnPct(e.target.value)}
                        className="h-7 text-xs"
                      />
                    </div>
                    <div className="flex items-center gap-2 rounded-lg border px-2.5 py-1.5">
                      <Label htmlFor="sa-prot-crit" className="shrink-0 text-xs">受保护严重(%)</Label>
                      <Input
                        id="sa-prot-crit"
                        value={saProtCritPct}
                        onChange={e => setSaProtCritPct(e.target.value)}
                        className="h-7 text-xs"
                      />
                    </div>
                    <div className="flex items-center gap-2 rounded-lg border px-2.5 py-1.5 sm:col-span-2">
                      <Label htmlFor="sa-cooldown" className="shrink-0 text-xs">同级复报冷却(分)</Label>
                      <Input
                        id="sa-cooldown"
                        value={saCooldownMin}
                        onChange={e => setSaCooldownMin(e.target.value)}
                        className="h-7 text-xs"
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      loading={busyAction === 'sa:status'}
                      disabled={Boolean(busyAction)}
                      onClick={() => void handleCheckStorageAlert()}
                    >
                      立即检查存储健康
                    </Button>
                    <Button type="submit" size="sm" loading={busyAction === 'sa:config'} disabled={Boolean(busyAction)}>
                      保存存储告警配置
                    </Button>
                  </div>
                </form>
              </CardContent>
            </Card>

            <Card className="lg:col-span-2">
              <CardHeader className="pb-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <CardTitle className="inline-flex items-center gap-1.5 text-sm">
                    <ShieldCheckIcon className="size-4 text-emerald-600" />
                    <span>本地离线隐私门禁（NudeNet 320n + YOLO 人形放大）</span>
                  </CardTitle>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={data?.privacyGuard?.modelReady ? 'default' : 'destructive'} className="text-[10px]">
                      {data?.privacyGuard?.modelReady
                        ? `模型已就绪 (${formatBytes(data.privacyGuard.modelSizeBytes)})`
                        : '未下载模型'}
                    </Badge>
                    <Badge variant="outline" className="text-[10px]">
                      已拦截 {data?.privacyGuard?.blockCount ?? 0} 次
                    </Badge>
                    {Boolean(data?.privacyGuard?.lastLatencyMs) && (
                      <Badge variant="secondary" className="text-[10px]">
                        耗时 {data?.privacyGuard?.lastLatencyMs} ms
                      </Badge>
                    )}
                  </div>
                </div>
                <CardDescription className="text-xs">
                  纯在 196 本地 CPU 先整帧检测、再对 YOLO 框出的每个人形裁切放大复检，专门保护按需「AI 看图分析」绝不把敏感画面发往云端（迎宾认人已改纯本地离线，永不上传任何图片）。
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form onSubmit={e => void handleSavePrivacyGuard(e)} className="flex flex-col gap-3">
                  <div className="grid gap-2.5 text-xs sm:grid-cols-2 lg:grid-cols-4">
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox checked={pgEnabled} onCheckedChange={v => setPgEnabled(Boolean(v))} />
                      <span>云端外发前本地检测裸露</span>
                    </label>
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox
                        checked={pgAllowMaleShirtless}
                        onCheckedChange={v => setPgAllowMaleShirtless(Boolean(v))}
                      />
                      <span>允许男士上身裸露（光膀子放行）</span>
                    </label>
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox checked={pgFailClosed} onCheckedChange={v => setPgFailClosed(Boolean(v))} />
                      <span>模型未就绪时阻止上传</span>
                    </label>
                    <div className="flex items-center gap-2 rounded-lg border px-2.5 py-1.5">
                      <Label htmlFor="pg-threshold" className="shrink-0 text-xs">敏感阈值</Label>
                      <Input
                        id="pg-threshold"
                        value={pgThreshold}
                        onChange={e => setPgThreshold(e.target.value)}
                        placeholder="0.5"
                        className="h-7 text-xs"
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      loading={busyAction === 'pg:download'}
                      disabled={Boolean(busyAction)}
                      onClick={() => void handleDownloadPrivacyModel()}
                    >
                      {data?.privacyGuard?.modelReady ? '校验本地模型' : '下载本地模型 (~12MB)'}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      loading={busyAction === 'pg:test'}
                      disabled={!selectedCam || Boolean(busyAction)}
                      onClick={() => void handleTestPrivacyGuard()}
                    >
                      本地检测当前画面
                    </Button>
                    <Button type="submit" size="sm" loading={busyAction === 'pg:config'} disabled={Boolean(busyAction)}>
                      保存隐私门禁
                    </Button>
                  </div>
                </form>
              </CardContent>
            </Card>

            <Card className="lg:col-span-2">
              <CardHeader className="pb-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <CardTitle className="inline-flex items-center gap-1.5 text-sm">
                    <UserCheckIcon className="size-4 text-primary" />
                    <span>本地人物片段分类与清理（YOLOv8n）</span>
                  </CardTitle>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={data?.personClassifier?.modelReady ? 'default' : 'destructive'} className="text-[10px]">
                      {data?.personClassifier?.modelReady
                        ? `模型已就绪 (${formatBytes(data.personClassifier.modelSizeBytes)})`
                        : '未下载模型'}
                    </Badge>
                    <Badge variant="outline" className="text-[10px]">
                      有人 {data?.personClassifier?.personCount ?? 0} 片 ({formatBytes(data?.personClassifier?.personBytes)})
                    </Badge>
                    <Badge variant="outline" className="text-[10px]">
                      {classified > 0 && `累计过滤 ${Math.round(100 * (classifier?.deletedEmptyCount ?? 0) / classified)}% · `}
                      已删无人 {data?.personClassifier?.deletedEmptyCount ?? 0} 片 (省 {formatBytes(data?.personClassifier?.freedEmptyBytes)})
                    </Badge>
                    <Badge variant="secondary" className="text-[10px]">
                      待补扫 {data?.recorder?.personClassifier?.pendingBackfillCount ?? data?.personClassifier?.unclassifiedCount ?? 0} 片
                    </Badge>
                    {Boolean(data?.personClassifier?.lastLatencyMs) && (
                      <Badge variant="secondary" className="text-[10px]">
                        耗时 {data?.personClassifier?.lastLatencyMs} ms
                      </Badge>
                    )}
                  </div>
                </div>
                <CardDescription className="text-xs">
                  196 本地离线运行 YOLOv8n COCO 人形识别：高召回防误删优先（宁可误留绝不误删，异常/不确定分片一律标为待分类保留）。
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form onSubmit={e => void handleSavePersonClassifier(e)} className="flex flex-col gap-3">
                  <div className="grid gap-2.5 text-xs sm:grid-cols-2 lg:grid-cols-4">
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox checked={pcEnabled} onCheckedChange={v => setPcEnabled(Boolean(v))} />
                      <span>启用本地人物分类</span>
                    </label>
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox checked={pcDeleteEmpty} onCheckedChange={v => setPcDeleteEmpty(Boolean(v))} />
                      <span>自动删除无人片段，保留有人前后各 1 分钟</span>
                    </label>
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox checked={pcBackfillEnabled} onCheckedChange={v => setPcBackfillEnabled(Boolean(v))} />
                      <span>后台补扫历史未分类录像</span>
                    </label>
                    <div className="flex items-center gap-2 rounded-lg border px-2.5 py-1.5">
                      <Label htmlFor="pc-threshold" className="shrink-0 text-xs">人物阈值 (推荐 0.30)</Label>
                      <Input
                        id="pc-threshold"
                        value={pcThreshold}
                        onChange={e => setPcThreshold(e.target.value)}
                        placeholder="0.3"
                        className="h-7 text-xs"
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      loading={busyAction === 'pc:download'}
                      disabled={Boolean(busyAction)}
                      onClick={() => void handleDownloadPersonModel()}
                    >
                      {data?.personClassifier?.modelReady ? '校验本地模型' : '下载本地模型 (~12MB)'}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      loading={busyAction === 'pc:test'}
                      disabled={!selectedCam || Boolean(busyAction)}
                      onClick={() => void handleTestPersonClassifier()}
                    >
                      本地检测当前画面
                    </Button>
                    <Button type="submit" size="sm" loading={busyAction === 'pc:config'} disabled={Boolean(busyAction)}>
                      保存人物分类配置
                    </Button>
                  </div>
                </form>
              </CardContent>
            </Card>

            <Card className="lg:col-span-2">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">摄像头端侧内置功能（纯本地生效）</CardTitle>
                <CardDescription className="text-xs">
                  直接写入摄像头本地固件，不依赖云端或手机 App；开启 WDR、3D 降噪与定时重启可兼顾画质与 7×24 稳定性。
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form onSubmit={e => void handleSaveFeatures(e)} className="flex flex-col gap-3">
                  <div className="grid gap-2.5 text-xs sm:grid-cols-2 lg:grid-cols-4">
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox checked={featReboot} onCheckedChange={v => setFeatReboot(Boolean(v))} />
                      <span>每周定时重启（周日 03:00）</span>
                    </label>
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox checked={featWdr} onCheckedChange={v => setFeatWdr(Boolean(v))} />
                      <span>宽动态（WDR 防逆光）</span>
                    </label>
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox checked={feat3dNr} onCheckedChange={v => setFeat3dNr(Boolean(v))} />
                      <span>3D 数字降噪（夜景降码率）</span>
                    </label>
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox checked={featLdc} onCheckedChange={v => setFeatLdc(Boolean(v))} />
                      <span>广角畸变矫正（LDC）</span>
                    </label>
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox checked={featAutoTrack} onCheckedChange={v => setFeatAutoTrack(Boolean(v))} />
                      <span>人形自动跟拍（水平）</span>
                    </label>
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox checked={featPrivacy} onCheckedChange={v => setFeatPrivacy(Boolean(v))} />
                      <span>物理隐私遮蔽（藏镜）</span>
                    </label>
                    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-2">
                      <Checkbox checked={featLed} onCheckedChange={v => setFeatLed(Boolean(v))} />
                      <span>机身状态指示灯</span>
                    </label>
                  </div>
                  <div className="flex items-center justify-end">
                    <Button type="submit" size="sm" disabled={!selectedCam} loading={busyAction === 'save-features'}>
                      应用端侧内置功能
                    </Button>
                  </div>
                </form>
              </CardContent>
            </Card>
          </div>
        </div>
      )}

      <ConfirmActionDialog
        open={Boolean(rawDeletion)}
        onOpenChange={open => { if (!open && busyAction !== 'delete-raw') setRawDeletion(null); }}
        title={rawDeletion?.files.length === 1 ? '永久删除这个片段？' : '永久删除这个时段的原片？'}
        description={rawDeletion?.description ?? ''}
        busy={busyAction === 'delete-raw'}
        onConfirm={deleteRaw}
      />
      <CameraInspectDialog
        open={inspectOpen}
        onOpenChange={setInspectOpen}
        cameraName={selectedCam?.name || '摄像头'}
        date={recDate}
        dates={recordingDates}
        items={recBucket === 'raw' ? recItems : []}
        segmentSeconds={segmentSeconds}
        loading={busyAction === 'recordings'}
        busyMark={false}
        busyPrune={busyAction === 'prune-unmarked-day'}
        onChangeDate={date => changeRecordingDate(date)}
        onToggleMark={handleToggleMark}
        onRequestPruneUnmarkedDay={() => requestPruneUnmarkedDay(recDate, recItems)}
      />
      <ConfirmActionDialog
        open={Boolean(pruneDayTarget)}
        onOpenChange={open => { if (!open && busyAction !== 'prune-unmarked-day') setPruneDayTarget(null); }}
        title={pruneDayTarget ? `清理 ${pruneDayTarget.date} 未标记片段？` : ''}
        description={pruneDayTarget?.description ?? ''}
        confirmLabel="确认清理"
        busy={busyAction === 'prune-unmarked-day'}
        onConfirm={handlePruneUnmarkedDay}
      />
      <ConfirmActionDialog
        open={Boolean(deleteTarget)}
        onOpenChange={open => {
          if (!open) setDeleteTarget(null);
        }}
        title="确认删除已归档录像？"
        description={deleteTarget ? `将永久删除 saved/${deleteTarget.filename}，删除后无法恢复。` : ''}
        busy={busyAction === 'delete-saved'}
        onConfirm={handleDeleteSaved}
      />
    </div>
  );
}
