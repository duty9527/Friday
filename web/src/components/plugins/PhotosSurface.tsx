import { SelectField, SelectItem } from '@/components/ui/select-field';
import { errorText } from '@friday/web/shared/format.js';
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  CopyIcon,
  DownloadIcon,
  FolderSearchIcon,
  ImagesIcon,
  LayersIcon,
  MapPinIcon,
  Maximize2Icon,
  PlayIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SearchIcon,
  Settings2Icon,
  ShieldAlertIcon,
  SparklesIcon,
  SquareIcon,
  StarIcon,
  TagIcon,
  Trash2Icon,
  XIcon,
  ZoomInIcon,
} from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PhotoLightboxDialog, type LightboxPhotoItem } from './PhotoLightboxDialog';
import { ConfirmActionDialog } from '@/components/shared/ConfirmActionDialog';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { Tabs, TabsList, TabsPanel, TabsTab } from '@/components/ui/tabs';
import { useFriday } from '@/lib/friday-store';
import { toast as notify } from '@/lib/notify';

interface PhotoItemView {
  id: string;
  relPath: string;
  filePath: string;
  fileName: string;
  ext: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  takenAt: string | null;
  year: string | null;
  cameraModel: string | null;
  locationName: string | null;
  liveVideoRelPath: string | null;
  trashedAt: number | null;
  aiStatus: 'pending' | 'done' | 'error';
  category: string | null;
  tags: string[];
  caption: string;
  ocrText: string;
  qualityScore: number | null;
  trashFlag: string;
  trashLabel: string;
  trashReason: string;
  isSensitive: boolean;
  manualKeep: boolean;
  manualOverride: boolean;
  model: string | null;
  serviceTier: string | null;
  resolution: string | null;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  error: string | null;
  hasEmbedding: boolean;
  thumbUrl: string;
  previewUrl: string;
  originalUrl: string;
  viewOriginalUrl?: string;
  matchScore?: number;
  vectorSimilarity?: number | null;
  matchReasons?: string[];
  recommendedKeep?: boolean;
  similarity?: number;
}

interface PhotoStats {
  totalActive: number;
  classified: number;
  pending: number;
  failed: number;
  embedded: number;
  trashCandidates: number;
  sensitiveCount: number;
  inTrashCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  classifyCostUsd: number;
  embedCostUsd: number;
  estimatedCostUsd: number;
  categories: Array<{ name: string; count: number }>;
  years: Array<{ year: string; total: number; classified: number }>;
  locations: Array<{ name: string; count: number }>;
  formats: Array<{ ext: string; count: number }>;
}

interface PhotoJobView {
  id: string;
  kind: string;
  status: 'running' | 'done' | 'cancelled' | 'error';
  total: number;
  processed: number;
  succeeded: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  message: string;
  startedAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

interface PhotoConfigView {
  photosDir: string;
  dataRoot: string;
  trashDir: string;
  classifyModel: string;
  embedModel: string;
  embedDimensions: number;
  serviceTier: 'standard' | 'flex';
  concurrency: number;
  enableGeo: boolean;
  enableHdOcrPass: boolean;
  categories: string[];
}

interface PhotosDashboardPayload {
  stats: PhotoStats;
  job: PhotoJobView | null;
  jobRunning: boolean;
  googleConfigured: boolean;
  photosDirExists: boolean;
  config: PhotoConfigView;
}

interface PhotoListPayload {
  total: number;
  limit: number;
  offset: number;
  items: PhotoItemView[];
}

interface PhotoSearchPayload {
  query: string;
  semanticUsed: boolean;
  semanticFallbackReason: string | null;
  total: number;
  items: PhotoItemView[];
}

interface PhotoDetailPayload {
  photo: PhotoItemView;
  similar: PhotoItemView[];
}

interface BurstGroupView {
  groupId: string;
  reason: 'exact_duplicate' | 'burst_similar';
  maxSimilarity: number;
  count: number;
  recommendedKeepId: string;
  takenAt: string | null;
  locationName: string | null;
  members: PhotoItemView[];
}

interface PhotoBurstsPayload {
  groupCount: number;
  totalRedundantCandidates: number;
  groups: BurstGroupView[];
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatUsdAndCny(usd: number): string {
  const safe = Math.max(0, Number(usd) || 0);
  const cny = safe * 7.25;
  return `$${safe.toFixed(4)} (≈ ¥${cny.toFixed(2)})`;
}

const PAGE_SIZE = 40;

export default function PhotosSurface() {
  const { authExpired, api } = useFriday();

  const [dashboard, setDashboard] = useState<PhotosDashboardPayload | null>(null);
  const [loadingDash, setLoadingDash] = useState(false);
  const [activeTab, setActiveTab] = useState('gallery');

  // Gallery & search filters
  const [selectedCategory, setSelectedCategory] = useState<string>('all');
  const [selectedYear, setSelectedYear] = useState<string>('all');
  const [sortOrder, setSortOrder] = useState<string>('taken_desc');
  const [sensitiveOnly, setSensitiveOnly] = useState(false);
  const [failedOnly, setFailedOnly] = useState(false);
  const [pageOffset, setPageOffset] = useState(0);
  const [galleryData, setGalleryData] = useState<PhotoListPayload>({ total: 0, limit: PAGE_SIZE, offset: 0, items: [] });
  const [galleryLoading, setGalleryLoading] = useState(false);

  const [searchDraft, setSearchDraft] = useState('');
  const [searchResult, setSearchResult] = useState<PhotoSearchPayload | null>(null);
  const [searching, setSearching] = useState(false);

  // Trash review tab
  const [trashReviewData, setTrashReviewData] = useState<PhotoListPayload>({ total: 0, limit: 60, offset: 0, items: [] });
  const [trashReviewLoading, setTrashReviewLoading] = useState(false);
  const [selectedTrashIds, setSelectedTrashIds] = useState<Set<string>>(() => new Set());

  // Bursts tab
  const [burstsData, setBurstsData] = useState<PhotoBurstsPayload | null>(null);
  const [burstsLoading, setBurstsLoading] = useState(false);

  // Trash bin & config tab
  const [trashBinData, setTrashBinData] = useState<PhotoListPayload>({ total: 0, limit: 60, offset: 0, items: [] });
  const [trashBinLoading, setTrashBinLoading] = useState(false);
  const [cfgDirty, setCfgDirty] = useState(false);
  const [cfgPhotosDir, setCfgPhotosDir] = useState('');
  const [cfgDataRoot, setCfgDataRoot] = useState('');
  const [cfgTrashDir, setCfgTrashDir] = useState('');
  const [cfgClassifyModel, setCfgClassifyModel] = useState('gemini-3.5-flash-lite');
  const [cfgEmbedModel, setCfgEmbedModel] = useState('gemini-embedding-2');
  const [cfgServiceTier, setCfgServiceTier] = useState<'standard' | 'flex'>('standard');
  const [cfgConcurrency, setCfgConcurrency] = useState('4');
  const [cfgEnableGeo, setCfgEnableGeo] = useState(true);
  const [cfgEnableHdOcr, setCfgEnableHdOcr] = useState(true);
  const [savingCfg, setSavingCfg] = useState(false);

  // Detail modal & original-image lightbox
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailData, setDetailData] = useState<PhotoDetailPayload | null>(null);
  const [editCategory, setEditCategory] = useState('');
  const [detailBusy, setDetailBusy] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [lightboxPhoto, setLightboxPhoto] = useState<LightboxPhotoItem | null>(null);

  // Confirm soft-trash dialog
  const [pendingTrashConfirm, setPendingTrashConfirm] = useState<{
    title: string;
    description: string;
    photoIds: string[];
  } | null>(null);
  const [trashConfirmBusy, setTrashConfirmBusy] = useState(false);

  const [actionBusy, setActionBusy] = useState(false);
  const mountedRef = useRef(true);
  const prevJobRunningRef = useRef(false);
  const detailMetaRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    detailMetaRef.current?.scrollTo({ top: 0 });
  }, [detailData?.photo.id]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const callPhotos = useCallback(
    async <T,>(action: string, args: Record<string, unknown> = {}, timeoutMs = 60_000) => {
      return api<{ ok: boolean; message?: string; data?: T }>(
        '/api/plugin-run',
        { plugin: 'photos', action, args },
        { timeoutMs },
      );
    },
    [api],
  );

  const syncConfigDraft = useCallback((cfg: PhotoConfigView, force = false) => {
    if (!force && cfgDirty) return;
    setCfgPhotosDir(cfg.photosDir);
    setCfgDataRoot(cfg.dataRoot);
    setCfgTrashDir(cfg.trashDir);
    setCfgClassifyModel(cfg.classifyModel);
    setCfgEmbedModel(cfg.embedModel);
    setCfgServiceTier(cfg.serviceTier);
    setCfgConcurrency(String(cfg.concurrency));
    setCfgEnableGeo(cfg.enableGeo);
    setCfgEnableHdOcr(cfg.enableHdOcrPass);
  }, [cfgDirty]);

  const loadDashboard = useCallback(async (silent = false) => {
    if (authExpired) return;
    if (!silent) setLoadingDash(true);
    try {
      const res = await callPhotos<PhotosDashboardPayload>('dashboard');
      if (!mountedRef.current) return;
      if (res.ok && res.data) {
        setDashboard(res.data);
        syncConfigDraft(res.data.config, false);
      }
    } catch (err) {
      if (!silent) notify.error(`加载相册概览失败：${errorText(err)}`);
    } finally {
      if (!silent && mountedRef.current) setLoadingDash(false);
    }
  }, [authExpired, callPhotos, syncConfigDraft]);

  const loadGallery = useCallback(async (offsetOverride?: number) => {
    if (authExpired) return;
    setGalleryLoading(true);
    try {
      const res = await callPhotos<PhotoListPayload>('list', {
        category: failedOnly ? 'all' : selectedCategory,
        status: failedOnly ? 'error' : undefined,
        year: selectedYear,
        sort: sortOrder,
        sensitiveOnly,
        limit: PAGE_SIZE,
        offset: offsetOverride ?? pageOffset,
      });
      if (!mountedRef.current) return;
      if (res.ok && res.data) {
        setGalleryData(res.data);
      }
    } catch (err) {
      notify.error(`加载照片列表失败：${errorText(err)}`);
    } finally {
      if (mountedRef.current) setGalleryLoading(false);
    }
  }, [authExpired, callPhotos, failedOnly, pageOffset, selectedCategory, selectedYear, sensitiveOnly, sortOrder]);

  const loadTrashReview = useCallback(async () => {
    if (authExpired) return;
    setTrashReviewLoading(true);
    try {
      const res = await callPhotos<PhotoListPayload>('list', {
        trashOnly: true,
        sort: 'quality_asc',
        limit: 80,
        offset: 0,
      });
      if (!mountedRef.current) return;
      if (res.ok && res.data) {
        setTrashReviewData(res.data);
        setSelectedTrashIds(new Set());
      }
    } catch (err) {
      notify.error(`加载废片候选失败：${errorText(err)}`);
    } finally {
      if (mountedRef.current) setTrashReviewLoading(false);
    }
  }, [authExpired, callPhotos]);

  const loadBursts = useCallback(async () => {
    if (authExpired) return;
    setBurstsLoading(true);
    try {
      const res = await callPhotos<PhotoBurstsPayload>('bursts', {
        minSimilarity: 0.90,
        maxGapSec: 120,
        limit: 40,
      });
      if (!mountedRef.current) return;
      if (res.ok && res.data) {
        setBurstsData(res.data);
      }
    } catch (err) {
      notify.error(`连拍去重检测失败：${errorText(err)}`);
    } finally {
      if (mountedRef.current) setBurstsLoading(false);
    }
  }, [authExpired, callPhotos]);

  const loadTrashBin = useCallback(async () => {
    if (authExpired) return;
    setTrashBinLoading(true);
    try {
      const res = await callPhotos<PhotoListPayload>('list', {
        inTrash: true,
        sort: 'taken_desc',
        limit: 80,
        offset: 0,
      });
      if (!mountedRef.current) return;
      if (res.ok && res.data) {
        setTrashBinData(res.data);
      }
    } catch (err) {
      notify.error(`加载回收站失败：${errorText(err)}`);
    } finally {
      if (mountedRef.current) setTrashBinLoading(false);
    }
  }, [authExpired, callPhotos]);

  // Initial load
  useEffect(() => {
    void loadDashboard();
  }, [loadDashboard]);

  // Reload gallery when filters or page change
  useEffect(() => {
    if (activeTab === 'gallery' && !searchResult) {
      void loadGallery();
    }
  }, [activeTab, loadGallery, searchResult]);

  useEffect(() => {
    if (activeTab === 'trash-review') void loadTrashReview();
    else if (activeTab === 'bursts') void loadBursts();
    else if (activeTab === 'settings') void loadTrashBin();
  }, [activeTab, loadBursts, loadTrashBin, loadTrashReview]);

  // Auto-poll dashboard while background job is running, and refresh visible tab on completion
  useEffect(() => {
    const running = Boolean(dashboard?.jobRunning);
    if (prevJobRunningRef.current && !running) {
      void loadGallery(0);
      if (activeTab === 'trash-review') void loadTrashReview();
      if (activeTab === 'bursts') void loadBursts();
    }
    prevJobRunningRef.current = running;

    if (!running || authExpired) return;
    const timer = window.setInterval(() => {
      void loadDashboard(true);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [activeTab, authExpired, dashboard?.jobRunning, loadBursts, loadDashboard, loadGallery, loadTrashReview]);

  const startScan = async () => {
    setActionBusy(true);
    try {
      const res = await callPhotos('scan', { async: true });
      if (res.ok) {
        notify.success(res.message || '后台目录扫描已启动');
        await loadDashboard(true);
      } else {
        notify.error(res.message || '启动扫描失败');
      }
    } catch (err) {
      notify.error(`启动扫描失败：${errorText(err)}`);
    } finally {
      setActionBusy(false);
    }
  };

  const startClassify = async (mode: 'sample' | 'pending' | 'retry_failed', limit: number, serviceTier: 'standard' | 'flex') => {
    setActionBusy(true);
    try {
      const res = await callPhotos('classify', { mode, limit, serviceTier, async: true });
      if (res.ok) {
        notify.success(res.message || 'AI 分类任务已启动');
        await loadDashboard(true);
      } else {
        notify.error(res.message || '启动 AI 分类失败');
      }
    } catch (err) {
      notify.error(`启动 AI 分类失败：${errorText(err)}`);
    } finally {
      setActionBusy(false);
    }
  };

  const cancelRunningJob = async () => {
    setActionBusy(true);
    try {
      const res = await callPhotos('job', { op: 'cancel' });
      if (res.ok) {
        notify.info(res.message || '已请求取消后台任务');
        await loadDashboard(true);
      }
    } catch (err) {
      notify.error(`取消任务失败：${errorText(err)}`);
    } finally {
      setActionBusy(false);
    }
  };

  const handleSearchSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const q = searchDraft.trim();
    if (!q) {
      setSearchResult(null);
      return;
    }
    setSearching(true);
    try {
      const res = await callPhotos<PhotoSearchPayload>('search', {
        query: q,
        category: selectedCategory !== 'all' && selectedCategory !== 'unclassified' ? selectedCategory : undefined,
        year: selectedYear !== 'all' ? selectedYear : undefined,
        limit: 40,
      });
      if (!mountedRef.current) return;
      if (res.ok && res.data) {
        setSearchResult(res.data);
      } else {
        notify.error(res.message || '搜图失败');
      }
    } catch (err) {
      notify.error(`搜图失败：${errorText(err)}`);
    } finally {
      if (mountedRef.current) setSearching(false);
    }
  };

  const clearSearch = () => {
    setSearchDraft('');
    setSearchResult(null);
  };

  const openPhotoDetail = useCallback(async (photoId: string) => {
    setDetailOpen(true);
    setDetailLoading(true);
    try {
      const res = await callPhotos<PhotoDetailPayload>('detail', { photoId });
      if (!mountedRef.current) return;
      if (res.ok && res.data) {
        setDetailData(res.data);
        setEditCategory(res.data.photo.category || '其他');
      } else {
        notify.error(res.message || '加载照片详情失败');
      }
    } catch (err) {
      notify.error(`加载照片详情失败：${errorText(err)}`);
    } finally {
      if (mountedRef.current) setDetailLoading(false);
    }
  }, [callPhotos]);

  const markManualKeep = async (photoId: string) => {
    setDetailBusy(true);
    try {
      const res = await callPhotos<{ photo: PhotoItemView }>('update', {
        photoId,
        manualKeep: true,
        trashFlag: 'none',
      });
      if (res.ok && res.data?.photo) {
        notify.success('已标记为保留（不再作为废片提示）');
        if (detailData?.photo.id === photoId) {
          setDetailData(prev => (prev ? { ...prev, photo: res.data!.photo } : prev));
        }
        await Promise.all([
          loadDashboard(true),
          activeTab === 'trash-review' ? loadTrashReview() : Promise.resolve(),
        ]);
      } else {
        notify.error(res.message || '更新失败');
      }
    } catch (err) {
      notify.error(`更新失败：${errorText(err)}`);
    } finally {
      setDetailBusy(false);
    }
  };

  const saveCategoryOverride = async () => {
    if (!detailData?.photo || !editCategory) return;
    setDetailBusy(true);
    try {
      const res = await callPhotos<{ photo: PhotoItemView }>('update', {
        photoId: detailData.photo.id,
        category: editCategory,
      });
      if (res.ok && res.data?.photo) {
        notify.success(`分类已更新为「${editCategory}」`);
        setDetailData(prev => (prev ? { ...prev, photo: res.data!.photo } : prev));
        void loadDashboard(true);
        if (!searchResult) void loadGallery();
      } else {
        notify.error(res.message || '保存分类失败');
      }
    } catch (err) {
      notify.error(`保存分类失败：${errorText(err)}`);
    } finally {
      setDetailBusy(false);
    }
  };

  const reclassifySinglePhoto = async (photoId: string) => {
    setDetailBusy(true);
    try {
      const res = await callPhotos('classify', {
        mode: 'reclassify',
        photoIds: [photoId],
        serviceTier: 'standard',
        async: false,
      }, 90_000);
      if (res.ok) {
        notify.success('已完成重新识别');
        await openPhotoDetail(photoId);
        void loadDashboard(true);
      } else {
        notify.error(res.message || '重新识别失败');
      }
    } catch (err) {
      notify.error(`重新识别失败：${errorText(err)}`);
    } finally {
      setDetailBusy(false);
    }
  };

  const confirmSoftTrash = async () => {
    if (!pendingTrashConfirm) return;
    setTrashConfirmBusy(true);
    try {
      const res = await callPhotos('trash', { photoIds: pendingTrashConfirm.photoIds });
      if (res.ok) {
        notify.success(res.message || '已安全移入回收站');
        if (detailData && pendingTrashConfirm.photoIds.includes(detailData.photo.id)) {
          setDetailOpen(false);
          setDetailData(null);
        }
        setPendingTrashConfirm(null);
        await Promise.all([
          loadDashboard(true),
          activeTab === 'trash-review' ? loadTrashReview() : Promise.resolve(),
          activeTab === 'bursts' ? loadBursts() : Promise.resolve(),
          activeTab === 'gallery' && !searchResult ? loadGallery() : Promise.resolve(),
        ]);
      } else {
        notify.error(res.message || '移入回收站失败');
      }
    } catch (err) {
      notify.error(`移入回收站失败：${errorText(err)}`);
    } finally {
      setTrashConfirmBusy(false);
    }
  };

  const restorePhotos = async (photoIds: string[]) => {
    setActionBusy(true);
    try {
      const res = await callPhotos('restore', { photoIds });
      if (res.ok) {
        notify.success(res.message || '已恢复到原相册路径');
        await Promise.all([loadDashboard(true), loadTrashBin()]);
        if (detailData && photoIds.includes(detailData.photo.id)) {
          await openPhotoDetail(detailData.photo.id);
        }
      } else {
        notify.error(res.message || '恢复失败');
      }
    } catch (err) {
      notify.error(`恢复失败：${errorText(err)}`);
    } finally {
      setActionBusy(false);
    }
  };

  const saveConfig = async (e: FormEvent) => {
    e.preventDefault();
    setSavingCfg(true);
    try {
      const res = await callPhotos('config', {
        photosDir: cfgPhotosDir.trim(),
        dataRoot: cfgDataRoot.trim(),
        trashDir: cfgTrashDir.trim(),
        classifyModel: cfgClassifyModel.trim(),
        embedModel: cfgEmbedModel.trim(),
        serviceTier: cfgServiceTier,
        concurrency: Number(cfgConcurrency) || 4,
        enableGeo: cfgEnableGeo,
        enableHdOcrPass: cfgEnableHdOcr,
      });
      if (res.ok) {
        setCfgDirty(false);
        notify.success('相册配置已保存');
        await loadDashboard(true);
      } else {
        notify.error(res.message || '保存配置失败');
      }
    } catch (err) {
      notify.error(`保存配置失败：${errorText(err)}`);
    } finally {
      setSavingCfg(false);
    }
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      notify.success(`已复制${label}`);
    } catch {
      notify.error('复制失败，请手动选中复制');
    }
  };

  const stats = dashboard?.stats;
  const activeItems = searchResult ? searchResult.items : galleryData.items;
  const totalPages = Math.max(1, Math.ceil(galleryData.total / PAGE_SIZE));
  const currentPage = Math.floor(pageOffset / PAGE_SIZE) + 1;

  const lightboxNavItems = useMemo(() => {
    if (activeTab === 'trash-review') return trashReviewData.items;
    if (activeTab === 'settings') return trashBinData.items;
    return activeItems;
  }, [activeItems, activeTab, trashBinData.items, trashReviewData.items]);

  const lightboxIndex = useMemo(
    () => (lightboxPhoto ? lightboxNavItems.findIndex(item => item.id === lightboxPhoto.id) : -1),
    [lightboxNavItems, lightboxPhoto],
  );

  const openPhotoLightbox = useCallback((photo: LightboxPhotoItem) => {
    setLightboxPhoto(photo);
    setLightboxOpen(true);
  }, []);

  const stepLightbox = useCallback((delta: -1 | 1) => {
    if (lightboxIndex < 0) return;
    const next = lightboxNavItems[lightboxIndex + delta];
    if (!next) return;
    setLightboxPhoto(next);
    if (detailOpen) {
      void openPhotoDetail(next.id);
    }
  }, [detailOpen, lightboxIndex, lightboxNavItems, openPhotoDetail]);

  const categoryOptions = useMemo(
    () => dashboard?.config.categories ?? [],
    [dashboard?.config.categories],
  );

  const toggleTrashSelect = (id: string, checked: boolean) => {
    setSelectedTrashIds(prev => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const selectAllTrashPage = () => {
    if (selectedTrashIds.size === trashReviewData.items.length) {
      setSelectedTrashIds(new Set());
    } else {
      setSelectedTrashIds(new Set(trashReviewData.items.map(i => i.id)));
    }
  };

  return (
    <div className="space-y-4">
      {/* Header & Controls */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <CardTitle className="flex items-center gap-2 text-base">
                <ImagesIcon className="size-4 text-primary" />
                <span>智能相册 · Google AI 分类与搜图</span>
                {dashboard?.googleConfigured ? (
                  <Badge variant="success">Gemini 就绪</Badge>
                ) : (
                  <Badge variant="warning">未检测到 Google Key</Badge>
                )}
              </CardTitle>
              <CardDescription className="mt-1 text-xs">
                {dashboard?.config.photosDir || '/mnt/photos/photos'} · 原图只读，清理仅软移入回收站（`store: false` 不留服务端缓存）
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={actionBusy || Boolean(dashboard?.jobRunning)}
                onClick={() => void startScan()}
              >
                <FolderSearchIcon className="size-3.5" />
                <span>扫描目录</span>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="default"
                disabled={actionBusy || Boolean(dashboard?.jobRunning) || !dashboard?.googleConfigured}
                onClick={() => void startClassify('sample', 100, 'standard')}
              >
                <SparklesIcon className="size-3.5" />
                <span>抽样 100 张试跑</span>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={actionBusy || Boolean(dashboard?.jobRunning) || !dashboard?.googleConfigured || (stats?.pending ?? 0) === 0}
                onClick={() => void startClassify('pending', 0, 'flex')}
              >
                <PlayIcon className="size-3.5" />
                <span>全量分类 (Flex 5折)</span>
              </Button>
              {(stats?.failed ?? 0) > 0 && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={actionBusy || Boolean(dashboard?.jobRunning)}
                  onClick={() => void startClassify('retry_failed', 0, 'standard')}
                >
                  <RotateCcwIcon className="size-3.5" />
                  <span>重试失败 ({stats?.failed})</span>
                </Button>
              )}
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="刷新概览"
                disabled={loadingDash}
                onClick={() => {
                  void loadDashboard();
                  if (activeTab === 'gallery' && !searchResult) void loadGallery();
                }}
              >
                <RefreshCwIcon className={loadingDash ? 'size-3.5 animate-spin' : 'size-3.5'} />
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {/* KPI Grid */}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
            <div className="rounded-lg border bg-muted/20 px-3 py-2">
              <div className="text-[11px] text-muted-foreground">已扫描照片</div>
              <div className="mt-0.5 text-lg font-semibold tabular-nums">{stats?.totalActive ?? 0}</div>
            </div>
            <div className="rounded-lg border bg-muted/20 px-3 py-2">
              <div className="text-[11px] text-muted-foreground">已 AI 分类</div>
              <div className="mt-0.5 text-lg font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                {stats?.classified ?? 0}
              </div>
            </div>
            <div className="rounded-lg border bg-muted/20 px-3 py-2">
              <div className="text-[11px] text-muted-foreground">已建语义向量</div>
              <div className="mt-0.5 text-lg font-semibold tabular-nums">{stats?.embedded ?? 0}</div>
            </div>
            <div className="rounded-lg border bg-muted/20 px-3 py-2">
              <div className="text-[11px] text-muted-foreground">疑似废片待审</div>
              <div className="mt-0.5 text-lg font-semibold tabular-nums text-amber-600 dark:text-amber-400">
                {stats?.trashCandidates ?? 0}
              </div>
            </div>
            <div className="rounded-lg border bg-muted/20 px-3 py-2">
              <div className="text-[11px] text-muted-foreground">安全回收站</div>
              <div className="mt-0.5 text-lg font-semibold tabular-nums">{stats?.inTrashCount ?? 0}</div>
            </div>
            <div className="rounded-lg border bg-muted/20 px-3 py-2">
              <div className="text-[11px] text-muted-foreground">累计估算费用</div>
              <div className="mt-0.5 truncate text-xs font-semibold tabular-nums">
                {formatUsdAndCny(stats?.estimatedCostUsd ?? 0)}
              </div>
            </div>
          </div>

          {/* Active / Latest Job Progress */}
          {dashboard?.job && (dashboard.jobRunning || dashboard.job.status === 'error') && (
            <div className="rounded-lg border bg-muted/30 px-3 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs">
                  {dashboard.jobRunning ? <Spinner className="size-3.5" /> : <AlertTriangleIcon className="size-3.5 text-amber-500" />}
                  <span className="font-medium">{dashboard.job.message || '后台处理中…'}</span>
                </div>
                {dashboard.jobRunning && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={actionBusy}
                    onClick={() => void cancelRunningJob()}
                  >
                    <SquareIcon className="size-3" />
                    <span>取消任务</span>
                  </Button>
                )}
              </div>
              {dashboard.job.total > 0 && (
                <div className="mt-2 flex items-center gap-2">
                  <progress
                    value={dashboard.job.processed}
                    max={Math.max(1, dashboard.job.total)}
                    className="h-2 w-full overflow-hidden rounded-full accent-primary"
                  />
                  <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                    {dashboard.job.processed}/{dashboard.job.total}
                  </span>
                </div>
              )}
            </div>
          )}

          {dashboard && !dashboard.photosDirExists && (
            <Alert variant="warning">
              <AlertTriangleIcon className="size-4" />
              <AlertDescription className="text-xs">
                当前配置的照片目录 <code>{dashboard.config.photosDir}</code> 不存在，请前往「回收站与配置」修改目录。
              </AlertDescription>
            </Alert>
          )}
        </CardContent>
      </Card>

      {/* Main Functional Tabs */}
      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList>
          <TabsTab value="gallery">
            <ImagesIcon className="size-3.5" />
            <span>相册与搜图</span>
          </TabsTab>
          <TabsTab value="trash-review">
            <Trash2Icon className="size-3.5" />
            <span>废片复核</span>
            {(stats?.trashCandidates ?? 0) > 0 && (
              <Badge variant="warning" className="ml-1">{stats?.trashCandidates}</Badge>
            )}
          </TabsTab>
          <TabsTab value="bursts">
            <LayersIcon className="size-3.5" />
            <span>连拍去重</span>
          </TabsTab>
          <TabsTab value="settings">
            <Settings2Icon className="size-3.5" />
            <span>回收站与配置</span>
            {(stats?.inTrashCount ?? 0) > 0 && (
              <Badge variant="secondary" className="ml-1">{stats?.inTrashCount}</Badge>
            )}
          </TabsTab>
        </TabsList>

        {/* Tab 1: Gallery & Semantic Search */}
        <TabsPanel value="gallery" className="mt-3 space-y-3">
          {/* Natural Language Search Bar */}
          <form onSubmit={handleSearchSubmit} className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-56 flex-1">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={searchDraft}
                onChange={e => setSearchDraft(e.target.value)}
                placeholder="自然语言以文搜图或搜票据/证件文字，如：海边日落、猫咪、宽带发票、咖啡…"
                className="pl-8"
              />
            </div>
            <Button type="submit" size="sm" loading={searching}>
              <span>搜图</span>
            </Button>
            {searchResult && (
              <Button type="button" size="sm" variant="outline" onClick={clearSearch}>
                <XIcon className="size-3.5" />
                <span>清空搜索</span>
              </Button>
            )}
          </form>

          {searchResult && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/20 px-3 py-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span>
                  搜索「<strong>{searchResult.query}</strong>」共找到 <strong>{searchResult.total}</strong> 张
                </span>
                <Badge variant={searchResult.semanticUsed ? 'success' : 'secondary'}>
                  {searchResult.semanticUsed ? 'Gemini 多模态向量 + OCR 融合' : '本地关键词/OCR'}
                </Badge>
              </div>
              {searchResult.semanticFallbackReason && (
                <span className="text-muted-foreground">{searchResult.semanticFallbackReason}</span>
              )}
            </div>
          )}

          {/* Category Filter Chips */}
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant={selectedCategory === 'all' && !sensitiveOnly && !failedOnly ? 'default' : 'outline'}
              onClick={() => {
                setSelectedCategory('all');
                setSensitiveOnly(false);
                setFailedOnly(false);
                setPageOffset(0);
              }}
            >
              全部 ({stats?.totalActive ?? 0})
            </Button>
            {(stats?.categories ?? []).map(cat => (
              <Button
                key={cat.name}
                type="button"
                size="xs"
                variant={selectedCategory === cat.name && !sensitiveOnly && !failedOnly ? 'default' : 'outline'}
                onClick={() => {
                  setSelectedCategory(cat.name);
                  setSensitiveOnly(false);
                  setFailedOnly(false);
                  setPageOffset(0);
                }}
              >
                <span>{cat.name}</span>
                {cat.count > 0 && <span className="ml-1 opacity-75">({cat.count})</span>}
              </Button>
            ))}
            <Button
              type="button"
              size="xs"
              variant={selectedCategory === 'unclassified' && !sensitiveOnly && !failedOnly ? 'default' : 'outline'}
              onClick={() => {
                setSelectedCategory('unclassified');
                setSensitiveOnly(false);
                setFailedOnly(false);
                setPageOffset(0);
              }}
            >
              未分类 ({stats?.pending ?? 0})
            </Button>
            {(stats?.failed ?? 0) > 0 && (
              <Button
                type="button"
                size="xs"
                variant={failedOnly ? 'destructive' : 'outline'}
                onClick={() => {
                  setFailedOnly(prev => !prev);
                  setSensitiveOnly(false);
                  setSelectedCategory('all');
                  setPageOffset(0);
                }}
              >
                <AlertTriangleIcon className="size-3" />
                <span>识别失败 ({stats?.failed})</span>
              </Button>
            )}
            <Button
              type="button"
              size="xs"
              variant={sensitiveOnly ? 'destructive' : 'outline'}
              onClick={() => {
                setSensitiveOnly(prev => !prev);
                setFailedOnly(false);
                setSelectedCategory('all');
                setPageOffset(0);
              }}
            >
              <ShieldAlertIcon className="size-3" />
              <span>敏感证件 ({stats?.sensitiveCount ?? 0})</span>
            </Button>
          </div>

          {/* Year & Sort Controls */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <div className="w-32">
                <SelectField
                  value={selectedYear}
                  onValueChange={(v) => {
                    setSelectedYear(v || 'all');
                    setPageOffset(0);
                  }}
                >
                  <SelectItem value="all">全部年份</SelectItem>
                  {(stats?.years ?? []).map(y => (
                    <SelectItem key={y.year} value={y.year}>
                      {y.year} ({y.classified}/{y.total})
                    </SelectItem>
                  ))}
                </SelectField>
              </div>
              {!searchResult && (
                <div className="w-36">
                  <SelectField
                    value={sortOrder}
                    onValueChange={(v) => {
                      setSortOrder(v || 'taken_desc');
                      setPageOffset(0);
                    }}
                  >
                    <SelectItem value="taken_desc">拍摄时间降序</SelectItem>
                    <SelectItem value="taken_asc">拍摄时间升序</SelectItem>
                    <SelectItem value="classified_desc">最新 AI 分类</SelectItem>
                    <SelectItem value="quality_desc">画质评分从高到低</SelectItem>
                    <SelectItem value="quality_asc">画质评分从低到高</SelectItem>
                  </SelectField>
                </div>
              )}
            </div>
            {!searchResult && (
              <span className="text-xs text-muted-foreground tabular-nums">
                共 {galleryData.total} 张 · 第 {currentPage}/{totalPages} 页
              </span>
            )}
          </div>

          {/* Photo Grid */}
          {galleryLoading || searching ? (
            <div className="flex items-center justify-center py-12 text-sm text-muted-foreground">
              <Spinner className="mr-2 size-4" />
              <span>加载照片中…</span>
            </div>
          ) : activeItems.length === 0 ? (
            <div className="rounded-xl border border-dashed py-12 text-center text-sm text-muted-foreground">
              {stats?.totalActive === 0
                ? '尚未扫描本地相册，请点击上方「扫描目录」或直接点「抽样 100 张试跑」。'
                : '当前筛选条件下没有照片。'}
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-7">
              {activeItems.map((photo, idx) => (
                <div
                  key={photo.id}
                  className="group overflow-hidden rounded-xl border bg-card transition-shadow hover:shadow-md"
                >
                  <button
                    type="button"
                    onClick={() => void openPhotoDetail(photo.id)}
                    className="block w-full text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  >
                    <div className="relative aspect-square w-full overflow-hidden bg-muted">
                      <img
                        src={photo.thumbUrl}
                        alt={photo.caption || photo.fileName}
                        loading={idx >= 4 ? 'lazy' : undefined}
                        decoding="async"
                        className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                      />
                      <div className="pointer-events-none absolute top-1.5 left-1.5 flex max-w-[75%] flex-wrap gap-1">
                        <Badge variant={photo.category ? 'secondary' : 'outline'} className="bg-background/85 text-[10px] backdrop-blur-xs">
                          {photo.category || (photo.aiStatus === 'error' ? '识别失败' : '未分类')}
                        </Badge>
                      </div>
                      <div className="pointer-events-none absolute top-1.5 right-1.5 flex flex-col items-end gap-1">
                        {photo.isSensitive && (
                          <Badge variant="error" className="text-[10px]">敏感</Badge>
                        )}
                        {photo.trashFlag !== 'none' && !photo.manualKeep && (
                          <Badge variant="warning" className="text-[10px]">{photo.trashLabel}</Badge>
                        )}
                        {photo.qualityScore !== null && (
                          <Badge variant="secondary" className="bg-background/85 text-[10px] backdrop-blur-xs">
                            ★ {photo.qualityScore}
                          </Badge>
                        )}
                      </div>
                    </div>
                    <div className="space-y-1 p-2">
                      <p className="line-clamp-2 min-h-8 text-xs leading-snug text-foreground">
                        {photo.caption || photo.fileName}
                      </p>
                      <div className="flex items-center justify-between gap-1 text-[11px] text-muted-foreground">
                        <span className="truncate">{photo.takenAt?.slice(0, 10) || photo.year || ''}</span>
                        <span className="truncate">{photo.locationName?.split('·')[0] || photo.ext.slice(1).toUpperCase()}</span>
                      </div>
                      {photo.matchReasons && photo.matchReasons.length > 0 && (
                        <div className="flex flex-wrap gap-1 pt-0.5">
                          {photo.matchReasons.slice(0, 2).map(r => (
                            <Badge key={r} variant="info" className="text-[10px]">{r}</Badge>
                          ))}
                        </div>
                      )}
                    </div>
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Pagination */}
          {!searchResult && galleryData.total > PAGE_SIZE && (
            <div className="flex items-center justify-center gap-2 pt-2">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={pageOffset <= 0}
                onClick={() => setPageOffset(Math.max(0, pageOffset - PAGE_SIZE))}
              >
                上一页
              </Button>
              <span className="text-xs text-muted-foreground tabular-nums">
                {currentPage} / {totalPages}
              </span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={pageOffset + PAGE_SIZE >= galleryData.total}
                onClick={() => setPageOffset(pageOffset + PAGE_SIZE)}
              >
                下一页
              </Button>
            </div>
          )}
        </TabsPanel>

        {/* Tab 2: Trash Review */}
        <TabsPanel value="trash-review" className="mt-3 space-y-3">
          <Alert>
            <CheckCircle2Icon className="size-4" />
            <AlertDescription className="text-xs">
              废片清理实行<strong>人工复核制</strong>：确认移入回收站后文件仅移动到 <code>{dashboard?.config.trashDir || '/mnt/photos/.friday-trash'}</code>，不会永久删除，随时可恢复。
            </AlertDescription>
          </Alert>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={trashReviewData.items.length === 0}
                onClick={selectAllTrashPage}
              >
                {selectedTrashIds.size === trashReviewData.items.length && trashReviewData.items.length > 0
                  ? '取消全选'
                  : `全选本页 (${trashReviewData.items.length})`}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="destructive"
                disabled={selectedTrashIds.size === 0}
                onClick={() => setPendingTrashConfirm({
                  title: `将 ${selectedTrashIds.size} 张废片移入回收站？`,
                  description: '文件将安全移入回收站目录（连同配套 Live Photo .mov），不会永久删除，随时可在「回收站与配置」中恢复。',
                  photoIds: [...selectedTrashIds],
                })}
              >
                <Trash2Icon className="size-3.5" />
                <span>移入回收站 ({selectedTrashIds.size})</span>
              </Button>
            </div>
            <Button type="button" size="xs" variant="ghost" onClick={() => void loadTrashReview()}>
              <RefreshCwIcon className="size-3.5" />
              <span>刷新</span>
            </Button>
          </div>

          {trashReviewLoading ? (
            <div className="flex items-center justify-center py-12 text-sm text-muted-foreground">
              <Spinner className="mr-2 size-4" />
              <span>加载疑似废片中…</span>
            </div>
          ) : trashReviewData.items.length === 0 ? (
            <div className="rounded-xl border border-dashed py-12 text-center text-sm text-muted-foreground">
              目前没有待复核的疑似废片。
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {trashReviewData.items.map(photo => {
                const checked = selectedTrashIds.has(photo.id);
                return (
                  <div key={photo.id} className="flex gap-3 rounded-xl border bg-card p-2.5">
                    <div className="flex flex-col items-center gap-2">
                      <Checkbox
                        checked={checked}
                        aria-label={`选择 ${photo.fileName}`}
                        onCheckedChange={val => toggleTrashSelect(photo.id, Boolean(val))}
                      />
                      <button
                        type="button"
                        onClick={() => void openPhotoDetail(photo.id)}
                        className="size-24 shrink-0 overflow-hidden rounded-lg bg-muted"
                      >
                        <img
                          src={photo.thumbUrl}
                          alt={photo.fileName}
                          loading="lazy"
                          decoding="async"
                          className="h-full w-full object-cover"
                        />
                      </button>
                    </div>
                    <div className="flex min-w-0 flex-1 flex-col justify-between gap-2">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-1">
                          <Badge variant="warning">{photo.trashLabel}</Badge>
                          {photo.qualityScore !== null && <Badge variant="outline">画质 {photo.qualityScore}/5</Badge>}
                          {photo.category && <Badge variant="secondary">{photo.category}</Badge>}
                        </div>
                        <p className="text-xs text-foreground">{photo.trashReason || photo.caption || photo.fileName}</p>
                        <p className="truncate text-[11px] text-muted-foreground">
                          {photo.takenAt || ''} · {formatBytes(photo.sizeBytes)} · {photo.relPath}
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={detailBusy}
                          onClick={() => void markManualKeep(photo.id)}
                        >
                          保留（非废片）
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="destructive"
                          onClick={() => setPendingTrashConfirm({
                            title: `移入回收站：${photo.fileName}`,
                            description: '该照片将软移入安全回收站，可随时一键恢复。',
                            photoIds: [photo.id],
                          })}
                        >
                          移入回收站
                        </Button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </TabsPanel>

        {/* Tab 3: Burst & Duplicate Deduplication */}
        <TabsPanel value="bursts" className="mt-3 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs text-muted-foreground">
              基于文件 SHA-256 精确去重 + 「120 秒内拍摄且 Gemini 向量相似度 ≥ 90%」自动聚组，按画质分自动标出建议保留项。
            </div>
            <Button type="button" size="xs" variant="outline" onClick={() => void loadBursts()}>
              <RefreshCwIcon className={burstsLoading ? 'size-3.5 animate-spin' : 'size-3.5'} />
              <span>重新检测</span>
            </Button>
          </div>

          {burstsLoading ? (
            <div className="flex items-center justify-center py-12 text-sm text-muted-foreground">
              <Spinner className="mr-2 size-4" />
              <span>分析连拍与重复照片组…</span>
            </div>
          ) : !burstsData || burstsData.groups.length === 0 ? (
            <div className="rounded-xl border border-dashed py-12 text-center text-sm text-muted-foreground">
              当前已向量化的照片中未发现高相似连拍或重复组（完成更多照片分类后效果更明显）。
            </div>
          ) : (
            <div className="space-y-3">
              {burstsData.groups.map(group => {
                const redundantIds = group.members.filter(m => !m.recommendedKeep).map(m => m.id);
                return (
                  <Card key={group.groupId}>
                    <CardHeader className="pb-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <Badge variant={group.reason === 'exact_duplicate' ? 'error' : 'info'}>
                            {group.reason === 'exact_duplicate' ? '完全重复文件' : `连拍相似 ${Math.round(group.maxSimilarity * 100)}%`}
                          </Badge>
                          <span className="font-medium">共 {group.count} 张</span>
                          {group.takenAt && <span className="text-muted-foreground">{group.takenAt}</span>}
                          {group.locationName && <span className="text-muted-foreground">{group.locationName}</span>}
                        </div>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={redundantIds.length === 0}
                          onClick={() => setPendingTrashConfirm({
                            title: `仅保留最佳 1 张，其余 ${redundantIds.length} 张移入回收站？`,
                            description: '保留 AI 推荐的最佳照片，其余相似/重复张将安全移入回收站目录（可随时恢复）。',
                            photoIds: redundantIds,
                          })}
                        >
                          <Trash2Icon className="size-3.5" />
                          <span>留推荐项，其余 {redundantIds.length} 张进回收站</span>
                        </Button>
                      </div>
                    </CardHeader>
                    <CardContent>
                      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4">
                        {group.members.map(member => (
                          <div
                            key={member.id}
                            className={
                              member.recommendedKeep
                                ? 'overflow-hidden rounded-lg border-2 border-emerald-500/70 bg-card'
                                : 'overflow-hidden rounded-lg border bg-card'
                            }
                          >
                            <button
                              type="button"
                              onClick={() => void openPhotoDetail(member.id)}
                              className="block w-full text-left"
                            >
                              <div className="relative aspect-square bg-muted">
                                <img
                                  src={member.thumbUrl}
                                  alt={member.fileName}
                                  loading="lazy"
                                  decoding="async"
                                  className="h-full w-full object-cover"
                                />
                                <div className="pointer-events-none absolute top-1.5 left-1.5 flex gap-1">
                                  {member.recommendedKeep ? (
                                    <Badge variant="success" className="text-[10px]">建议保留</Badge>
                                  ) : (
                                    <Badge variant="secondary" className="bg-background/85 text-[10px]">候选清理</Badge>
                                  )}
                                </div>
                                {member.qualityScore !== null && (
                                  <Badge variant="secondary" className="pointer-events-none absolute top-1.5 right-1.5 bg-background/85 text-[10px]">
                                    ★ {member.qualityScore}
                                  </Badge>
                                )}
                              </div>
                              <div className="space-y-0.5 p-2 text-[11px]">
                                <div className="truncate font-medium">{member.fileName}</div>
                                <div className="text-muted-foreground">{formatBytes(member.sizeBytes)} · {member.takenAt?.slice(11) || ''}</div>
                              </div>
                            </button>
                          </div>
                        ))}
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </TabsPanel>

        {/* Tab 4: Trash Bin & Config */}
        <TabsPanel value="settings" className="mt-3 space-y-4">
          {/* Trash Bin */}
          <Card>
            <CardHeader className="pb-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <CardTitle className="text-sm">安全回收站 ({trashBinData.total})</CardTitle>
                  <CardDescription className="text-xs">
                    回收站路径：{dashboard?.config.trashDir || '/mnt/photos/.friday-trash'}
                  </CardDescription>
                </div>
                <div className="flex gap-1.5">
                  {trashBinData.items.length > 0 && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={actionBusy}
                      onClick={() => void restorePhotos(trashBinData.items.map(i => i.id))}
                    >
                      <RotateCcwIcon className="size-3.5" />
                      <span>全部恢复</span>
                    </Button>
                  )}
                  <Button type="button" size="xs" variant="ghost" onClick={() => void loadTrashBin()}>
                    <RefreshCwIcon className={trashBinLoading ? 'size-3.5 animate-spin' : 'size-3.5'} />
                  </Button>
                </div>
              </div>
            </CardHeader>
            <CardContent>
              {trashBinData.items.length === 0 ? (
                <p className="py-4 text-center text-xs text-muted-foreground">回收站为空</p>
              ) : (
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 md:grid-cols-6">
                  {trashBinData.items.map(item => (
                    <div key={item.id} className="overflow-hidden rounded-lg border bg-card">
                      <button
                        type="button"
                        onClick={() => void openPhotoDetail(item.id)}
                        className="block aspect-square w-full bg-muted"
                      >
                        <img
                          src={item.thumbUrl}
                          alt={item.fileName}
                          loading="lazy"
                          decoding="async"
                          className="h-full w-full object-cover opacity-80"
                        />
                      </button>
                      <div className="space-y-1 p-1.5">
                        <div className="truncate text-[11px]">{item.fileName}</div>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          className="w-full"
                          disabled={actionBusy}
                          onClick={() => void restorePhotos([item.id])}
                        >
                          恢复原位
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          {/* Config Form */}
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm">相册与 Gemini 模型配置</CardTitle>
              <CardDescription className="text-xs">
                复用 Friday 主模型中心的 Google API Key；默认索引与缩略图缓存存于 /mnt/data，避免占用系统盘。
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={saveConfig} className="space-y-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="photos-dir">照片源目录</Label>
                    <Input
                      id="photos-dir"
                      value={cfgPhotosDir}
                      onChange={e => { setCfgPhotosDir(e.target.value); setCfgDirty(true); }}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="photos-data-root">索引与缩略图目录</Label>
                    <Input
                      id="photos-data-root"
                      value={cfgDataRoot}
                      onChange={e => { setCfgDataRoot(e.target.value); setCfgDirty(true); }}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="photos-trash-dir">安全回收站目录</Label>
                    <Input
                      id="photos-trash-dir"
                      value={cfgTrashDir}
                      onChange={e => { setCfgTrashDir(e.target.value); setCfgDirty(true); }}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="photos-classify-model">语义分类模型</Label>
                    <Input
                      id="photos-classify-model"
                      value={cfgClassifyModel}
                      onChange={e => { setCfgClassifyModel(e.target.value); setCfgDirty(true); }}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="photos-embed-model">多模态向量模型</Label>
                    <Input
                      id="photos-embed-model"
                      value={cfgEmbedModel}
                      onChange={e => { setCfgEmbedModel(e.target.value); setCfgDirty(true); }}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <Label>默认推理档位</Label>
                      <SelectField
                        value={cfgServiceTier}
                        onValueChange={v => {
                          setCfgServiceTier(v === 'flex' ? 'flex' : 'standard');
                          setCfgDirty(true);
                        }}
                      >
                        <SelectItem value="standard">Standard (实时)</SelectItem>
                        <SelectItem value="flex">Flex (5 折省钱)</SelectItem>
                      </SelectField>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="photos-concurrency">并发数 (1-16)</Label>
                      <Input
                        id="photos-concurrency"
                        type="number"
                        min={1}
                        max={16}
                        value={cfgConcurrency}
                        onChange={e => { setCfgConcurrency(e.target.value); setCfgDirty(true); }}
                      />
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-4 pt-1 text-xs">
                  <label className="flex items-center gap-2">
                    <Checkbox
                      checked={cfgEnableGeo}
                      onCheckedChange={v => { setCfgEnableGeo(Boolean(v)); setCfgDirty(true); }}
                    />
                    <span>启用高德 GPS 逆地理编码（将坐标转为城市/地点）</span>
                  </label>
                  <label className="flex items-center gap-2">
                    <Checkbox
                      checked={cfgEnableHdOcr}
                      onCheckedChange={v => { setCfgEnableHdOcr(Boolean(v)); setCfgDirty(true); }}
                    />
                    <span>票据/证件/截图自动触发二次高清 OCR</span>
                  </label>
                </div>

                <div className="flex items-center gap-2">
                  <Button type="submit" size="sm" loading={savingCfg}>
                    保存配置
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>
        </TabsPanel>
      </Tabs>

      {/* Photo Detail Modal (top-right X close only, no duplicate bottom close button) */}
      <Dialog open={detailOpen} onOpenChange={setDetailOpen}>
        <DialogPopup className="max-h-[88dvh] max-w-6xl overflow-hidden md:h-[min(86dvh,820px)]">
          <DialogHeader className="shrink-0 border-b pb-3 pe-12">
            <DialogTitle className="truncate text-base">
              {detailData?.photo.fileName || '照片详情'}
            </DialogTitle>
            <DialogDescription className="truncate text-xs">
              {detailData?.photo.relPath || ''}
            </DialogDescription>
          </DialogHeader>

          {detailLoading || !detailData ? (
            <div className="flex flex-1 items-center justify-center py-16 text-sm text-muted-foreground">
              <Spinner className="mr-2 size-4" />
              <span>加载照片详情…</span>
            </div>
          ) : (
            <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto overscroll-contain px-6 py-4 md:grid-cols-[minmax(0,1.25fr)_minmax(320px,1fr)] md:overflow-hidden">
              {/* Preview Image (pinned full-height on desktop so right-pane scrolling never clips image) */}
              <div className="flex flex-col gap-2.5 md:min-h-0 md:overflow-hidden">
                <div className="group relative flex min-h-56 items-center justify-center overflow-hidden rounded-xl border bg-muted/40 p-2 md:min-h-0 md:flex-1">
                  <button
                    type="button"
                    aria-label="点击查看原图并缩放"
                    title="点击查看原图（支持滚轮缩放、拖拽、全屏）"
                    onClick={() => openPhotoLightbox(detailData.photo)}
                    className="flex h-full min-h-0 w-full cursor-zoom-in items-center justify-center focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  >
                    <img
                      src={detailData.photo.previewUrl}
                      alt={detailData.photo.caption || detailData.photo.fileName}
                      className="max-h-[50dvh] max-w-full rounded-md object-contain md:max-h-full"
                    />
                  </button>
                  <span className="pointer-events-none absolute right-2.5 bottom-2.5 inline-flex items-center gap-1 rounded-md bg-black/65 px-2 py-1 text-[11px] text-white opacity-0 transition-opacity group-hover:opacity-100">
                    <ZoomInIcon className="size-3" />
                    <span>点击查看大图</span>
                  </span>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <Button
                    id="photo-detail-view-original"
                    type="button"
                    size="xs"
                    variant="default"
                    onClick={() => openPhotoLightbox(detailData.photo)}
                  >
                    <Maximize2Icon className="size-3.5" />
                    <span>查看原图</span>
                  </Button>
                  <a
                    href={detailData.photo.originalUrl}
                    download={detailData.photo.fileName}
                    className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs hover:bg-muted"
                  >
                    <DownloadIcon className="size-3.5" />
                    <span>下载原图 ({formatBytes(detailData.photo.sizeBytes)})</span>
                  </a>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => void copyText(detailData.photo.filePath, '文件路径')}
                  >
                    <CopyIcon className="size-3.5" />
                    <span>复制路径</span>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={detailBusy}
                    onClick={() => void reclassifySinglePhoto(detailData.photo.id)}
                  >
                    <SparklesIcon className="size-3.5" />
                    <span>重新 AI 识别</span>
                  </Button>
                </div>
              </div>

              {/* Metadata & AI Annotations (scrolls independently on desktop) */}
              <div
                ref={detailMetaRef}
                data-testid="photo-detail-meta"
                className="space-y-3 text-xs md:min-h-0 md:overflow-y-auto md:overscroll-contain md:pe-2"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  {detailData.photo.isSensitive && <Badge variant="error">敏感隐私图</Badge>}
                  {detailData.photo.trashFlag !== 'none' && !detailData.photo.manualKeep && (
                    <Badge variant="warning">疑似废片：{detailData.photo.trashLabel}</Badge>
                  )}
                  {detailData.photo.manualKeep && <Badge variant="success">人工标记保留</Badge>}
                  {detailData.photo.qualityScore !== null && (
                    <Badge variant="secondary">
                      <StarIcon className="mr-0.5 size-3" />
                      画质 {detailData.photo.qualityScore}/5
                    </Badge>
                  )}
                  {detailData.photo.liveVideoRelPath && <Badge variant="outline">Live Photo</Badge>}
                </div>

                {/* Manual Category Override */}
                <div className="flex items-end gap-2">
                  <div className="flex-1 space-y-1">
                    <Label>主分类</Label>
                    <SelectField value={editCategory} onValueChange={v => setEditCategory(v || '其他')}>
                      {categoryOptions.map(c => (
                        <SelectItem key={c} value={c}>{c}</SelectItem>
                      ))}
                    </SelectField>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={detailBusy || (detailData.photo.aiStatus === 'done' && editCategory === (detailData.photo.category || '其他'))}
                    onClick={() => void saveCategoryOverride()}
                  >
                    保存分类
                  </Button>
                </div>

                {detailData.photo.aiStatus === 'error' && detailData.photo.error && (
                  <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-2.5 text-destructive">
                    <div className="mb-1 flex items-center gap-1 font-medium">
                      <AlertTriangleIcon className="size-3.5 shrink-0" />
                      <span>AI 识别失败原因</span>
                    </div>
                    <p className="break-words leading-relaxed">{detailData.photo.error}</p>
                  </div>
                )}

                {detailData.photo.caption && (
                  <div className="rounded-lg border bg-muted/20 p-2.5">
                    <div className="mb-1 font-medium text-muted-foreground">AI 画面描述</div>
                    <p className="leading-relaxed text-foreground">{detailData.photo.caption}</p>
                  </div>
                )}

                {detailData.photo.tags.length > 0 && (
                  <div className="space-y-1">
                    <div className="flex items-center gap-1 font-medium text-muted-foreground">
                      <TagIcon className="size-3" />
                      <span>细粒度标签</span>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {detailData.photo.tags.map(t => (
                        <Badge key={t} variant="secondary">{t}</Badge>
                      ))}
                    </div>
                  </div>
                )}

                {detailData.photo.ocrText && (
                  <div className="rounded-lg border bg-muted/20 p-2.5">
                    <div className="mb-1 flex items-center justify-between">
                      <span className="font-medium text-muted-foreground">OCR 提取文字</span>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => void copyText(detailData.photo.ocrText, 'OCR 文字')}
                      >
                        <CopyIcon className="size-3" />
                        <span>复制</span>
                      </Button>
                    </div>
                    <p className="max-h-32 overflow-y-auto whitespace-pre-wrap leading-relaxed text-foreground">
                      {detailData.photo.ocrText}
                    </p>
                  </div>
                )}

                {detailData.photo.trashReason && (
                  <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 text-amber-800 dark:text-amber-200">
                    废片原因：{detailData.photo.trashReason}
                  </div>
                )}

                {/* EXIF Specs */}
                <div className="space-y-1 rounded-lg border p-2.5 text-[11px] text-muted-foreground">
                  <div>拍摄时间：{detailData.photo.takenAt || '未知'}</div>
                  {detailData.photo.locationName && (
                    <div className="flex items-center gap-1">
                      <MapPinIcon className="size-3 shrink-0" />
                      <span>{detailData.photo.locationName}</span>
                    </div>
                  )}
                  {detailData.photo.cameraModel && <div>拍摄设备：{detailData.photo.cameraModel}</div>}
                  <div>
                    规格：{detailData.photo.width && detailData.photo.height ? `${detailData.photo.width}×${detailData.photo.height}` : '未知'} · {detailData.photo.ext.slice(1).toUpperCase()} · {formatBytes(detailData.photo.sizeBytes)}
                  </div>
                  {detailData.photo.model && (
                    <div>
                      模型：{detailData.photo.model} ({detailData.photo.serviceTier || 'standard'}, {detailData.photo.resolution || 'low'}) · {detailData.photo.inputTokens}+{detailData.photo.outputTokens} tokens
                    </div>
                  )}
                </div>

                {/* Actions */}
                <div className="flex flex-wrap gap-2 pt-1">
                  {detailData.photo.trashFlag !== 'none' && !detailData.photo.manualKeep && !detailData.photo.trashedAt && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={detailBusy}
                      onClick={() => void markManualKeep(detailData.photo.id)}
                    >
                      标记保留（非废片）
                    </Button>
                  )}
                  {detailData.photo.trashedAt ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="default"
                      disabled={actionBusy}
                      onClick={() => void restorePhotos([detailData.photo.id])}
                    >
                      <RotateCcwIcon className="size-3.5" />
                      <span>从回收站恢复</span>
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="xs"
                      variant="destructive"
                      onClick={() => setPendingTrashConfirm({
                        title: `移入回收站：${detailData.photo.fileName}`,
                        description: '该照片将被安全移入回收站目录（不会永久删除），随时可恢复。',
                        photoIds: [detailData.photo.id],
                      })}
                    >
                      <Trash2Icon className="size-3.5" />
                      <span>移入回收站</span>
                    </Button>
                  )}
                </div>

                {/* Visually Similar Neighbors */}
                {detailData.similar.length > 0 && (
                  <div className="space-y-1.5 pt-2">
                    <div className="font-medium text-muted-foreground">视觉相似照片</div>
                    <div className="grid grid-cols-4 gap-1.5">
                      {detailData.similar.slice(0, 8).map(sim => (
                        <button
                          key={sim.id}
                          type="button"
                          onClick={() => void openPhotoDetail(sim.id)}
                          className="relative aspect-square overflow-hidden rounded-md border bg-muted"
                        >
                          <img
                            src={sim.thumbUrl}
                            alt={sim.fileName}
                            loading="lazy"
                            decoding="async"
                            className="h-full w-full object-cover"
                          />
                          {sim.similarity !== undefined && (
                            <span className="pointer-events-none absolute right-0.5 bottom-0.5 rounded bg-black/70 px-1 text-[10px] text-white">
                              {Math.round(sim.similarity * 100)}%
                            </span>
                          )}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </DialogPopup>
      </Dialog>

      {/* Original Image Fullscreen Zoom/Pan Viewer */}
      <PhotoLightboxDialog
        open={lightboxOpen}
        onOpenChange={setLightboxOpen}
        photo={lightboxPhoto}
        hasPrev={lightboxIndex > 0}
        hasNext={lightboxIndex >= 0 && lightboxIndex + 1 < lightboxNavItems.length}
        onPrev={() => stepLightbox(-1)}
        onNext={() => stepLightbox(1)}
        positionLabel={lightboxIndex >= 0 ? `${lightboxIndex + 1} / ${lightboxNavItems.length}` : undefined}
      />

      {/* Soft-Trash Confirmation Dialog */}
      <ConfirmActionDialog
        open={Boolean(pendingTrashConfirm)}
        onOpenChange={open => { if (!open) setPendingTrashConfirm(null); }}
        title={pendingTrashConfirm?.title || '确认移入回收站？'}
        description={pendingTrashConfirm?.description || ''}
        confirmLabel="移入回收站"
        destructive
        busy={trashConfirmBusy}
        onConfirm={confirmSoftTrash}
      />
    </div>
  );
}
