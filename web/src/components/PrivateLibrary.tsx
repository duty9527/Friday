import { useEffect, useRef, useState } from 'react';
import { Images, Lock, X } from 'lucide-react';
import { Button } from '@/components/ui/button';

type Item = {
  id: number;
  path: string;
  size: number;
  ext: string;
  type: string;
};
type Result = { total: number; items: Item[] };
const endpoint = '/api/library';
function Photo({ src }: { src: string }) {
  const [failed, setFailed] = useState(false);
  return failed ? (
    <span>暂无预览</span>
  ) : (
    <img
      loading="lazy"
      className="size-full object-contain"
      src={src}
      alt=""
      onError={() => setFailed(true)}
    />
  );
}

export function PrivateLibrary() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="ghost"
        size="xs"
        aria-label="私人资料库"
        title="私人资料库"
        onClick={() => {
          setOpen(true);
          dialog.current?.showModal();
        }}
      >
        <Images className="size-4" />
        <span className="hidden xl:inline">资料库</span>
      </Button>
      <dialog
        ref={dialog}
        aria-label="私人资料库"
        onClose={() => setOpen(false)}
        className="m-auto h-[90dvh] w-[min(96vw,1100px)] rounded-xl border bg-background text-foreground shadow-xl backdrop:bg-black/55"
      >
        <div className="flex h-full flex-col gap-4 p-4 sm:p-6">
          <div className="flex items-center gap-2">
            <Images className="size-5" />
            <h2 className="flex-1 font-semibold">私人资料库</h2>
            <Button
              variant="ghost"
              size="xs"
              aria-label="关闭"
              onClick={() => dialog.current?.close()}
            >
              <X />
            </Button>
          </div>
          {open && <Library />}
        </div>
      </dialog>
    </>
  );
}

function Library() {
  const [source, setSource] = useState('album');
  const [kind, setKind] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(0);
  const [status, setStatus] = useState('读取中…');
  const [result, setResult] = useState<Result>();
  const [selected, select] = useState<Item>();
  const [attempt, login] = useState(0);
  const key = useRef('');
  const album = source === 'album';
  const file = (item: Item) =>
    endpoint + '/file?source=' + source + '&id=' + item.id;
  useEffect(() => {
    const controller = new AbortController();
    setResult(undefined);
    setStatus('读取中…');
    const timer = setTimeout(async () => {
      try {
        const headers: Record<string, string> = {};
        if (key.current) headers['x-library-key'] = key.current;
        key.current = '';
        const res = await fetch(
          endpoint +
            '?' +
            new URLSearchParams({ source, kind, q, page: String(page) }),
          { headers, signal: controller.signal },
        );
        if (res.status === 401) {
          setStatus(
            headers['x-library-key']
              ? '口令错误，请重试'
              : '请输入私人资料库口令',
          );
          return;
        }
        if (!res.ok) throw Error();
        setResult(await res.json());
        setStatus('');
      } catch {
        if (!controller.signal.aborted)
          setStatus('资料库离线，请检查磁盘和索引');
      }
    }, 220);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [source, kind, q, page, attempt]);
  if (status.includes('口令'))
    return (
      <form
        className="m-auto grid w-full max-w-sm gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          key.current = String(
            new FormData(event.currentTarget).get('password'),
          ).trim();
          login(attempt + 1);
        }}
      >
        <Lock className="size-7" />
        <p>{status}</p>
        <input
          aria-label="口令"
          autoComplete="current-password"
          name="password"
          type="password"
          required
          className="rounded-md border p-2"
        />
        <Button type="submit">解锁</Button>
      </form>
    );
  if (selected) {
    const src = file(selected);
    return (
      <>
        <div className="flex gap-3">
          <Button variant="outline" onClick={() => select(undefined)}>
            返回列表
          </Button>
          <a className="ml-auto underline" href={src + '&download'}>
            下载原件
          </a>
        </div>
        <div className="grid min-h-0 flex-1 place-items-center overflow-auto rounded-lg bg-muted">
          {selected.type === 'image' ? (
            <Photo
              src={
                src +
                (['heic', 'dng'].includes(selected.ext) ? '&preview=large' : '')
              }
            />
          ) : selected.type === 'audio' ? (
            <audio controls src={src} />
          ) : selected.type === 'video' ? (
            <video
              className="max-h-[55dvh] max-w-full"
              controls
              playsInline
              src={src}
            />
          ) : (
            <p>请下载原件查看文档</p>
          )}
        </div>
        <p className="break-all text-sm">
          {selected.path} · {(selected.size / 1048576).toFixed(2)} MB
        </p>
      </>
    );
  }
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {['album', 'wechat'].map((s, i) => (
          <Button
            key={s}
            variant={source === s ? 'default' : 'outline'}
            onClick={() => {
              setSource(s);
              setKind('');
              setPage(0);
              setQ('');
            }}
          >
            {i ? '微信资料' : '私人相册'}
          </Button>
        ))}
        <Button
          variant="ghost"
          className="ml-auto"
          onClick={async () => {
            const res = await fetch(endpoint + '/lock');
            if (res.ok) {
              setResult(undefined);
              setQ('');
              setPage(0);
              login(attempt + 1);
            }
          }}
        >
          <Lock />
          锁定
        </Button>
      </div>
      <div className="flex gap-2 text-sm">
        <input
          type="search"
          aria-label="搜索资料"
          placeholder={
            album
              ? '日期或文件名，如 2025-01'
              : '联系人、群名、日期、文件名或扩展名'
          }
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setPage(0);
          }}
          className="min-w-0 flex-1 rounded-md border px-3 py-2"
        />
        <select
          className="rounded-md border bg-background px-2"
          aria-label="类型"
          value={kind}
          onChange={(e) => {
            setKind(e.target.value);
            setPage(0);
          }}
        >
          <option value="">全部类型</option>
          <option value="image">图片</option>
          <option value="video">视频</option>
          {!album && (
            <>
              <option value="audio">语音</option>
              <option value="document">文档</option>
            </>
          )}
        </select>
      </div>
      <div key={page} className="min-h-0 flex-1 overflow-auto">
        {status ||
          (!result?.total ? (
            '没有匹配的资料'
          ) : (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {result.items.map((item) => (
                <button
                  key={source + item.id}
                  className="min-w-0 overflow-hidden rounded-lg border text-left hover:border-primary"
                  onClick={() => select(item)}
                  title={item.path}
                >
                  <span className="flex aspect-video items-center justify-center overflow-hidden bg-muted text-sm">
                    {['video', 'image'].includes(item.type) ? (
                      <Photo src={file(item) + '&preview=small'} />
                    ) : item.type === 'audio' ? (
                      '▶ 语音'
                    ) : (
                      item.ext.toUpperCase() || '文档'
                    )}
                  </span>
                  <span className="block truncate px-2 pt-2 text-xs font-medium">
                    {item.path.split('/').pop()}
                  </span>
                  <span className="block truncate p-2 text-xs text-muted-foreground">
                    {item.ext.toUpperCase()} ·{' '}
                    {item.path.slice(0, item.path.lastIndexOf('/'))}
                  </span>
                </button>
              ))}
            </div>
          ))}
      </div>
      {result && (
        <div className="flex items-center gap-2 text-xs">
          <span className="mr-auto">
            {result.total.toLocaleString()} 项 · 第 {page + 1} 页
          </span>
          <Button
            variant="outline"
            disabled={!page}
            onClick={() => setPage(page - 1)}
          >
            上一页
          </Button>
          <Button
            variant="outline"
            disabled={(page + 1) * 24 >= result.total}
            onClick={() => setPage(page + 1)}
          >
            下一页
          </Button>
        </div>
      )}
    </>
  );
}
