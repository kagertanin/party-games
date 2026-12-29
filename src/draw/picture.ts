// Keep the decoded image for captions, voting and the recap. Only the current
// drawing is held, even when a slow request finishes after the next turn.
export function loadPicture(
  path: string,
  server: string,
  requestCopy: (path: string) => void,
  onReady: () => void,
) {
  const loading = document.createElement("div");
  loading.className = "draw-picture blank picture-loading";
  loading.innerHTML = `<span role="status">Загружаем рисунок…</span>
    <button type="button" hidden>Загрузить ещё раз</button>`;
  const label = loading.querySelector("span")!;
  const retry = loading.querySelector("button")!;
  let image: HTMLImageElement | undefined;
  let disposed = false;
  let attempt = 0;
  let copyRequested = false;
  let transfer: AbortController | undefined;
  let nextTry: ReturnType<typeof setTimeout>;
  let backup: ReturnType<typeof setTimeout>;
  let showRetry: ReturnType<typeof setTimeout>;

  function stop() {
    clearTimeout(nextTry);
    clearTimeout(backup);
    clearTimeout(showRetry);
    transfer?.abort();
  }
  async function decode(blob: Blob) {
    if (disposed || image) return;
    const candidate = new Image();
    candidate.className = "draw-picture";
    candidate.alt = "Рисунок игрока";
    candidate.src = URL.createObjectURL(blob);
    try {
      await candidate.decode();
      if (candidate.naturalWidth !== 640 || candidate.naturalHeight !== 480)
        throw Error("Unexpected drawing dimensions");
      if (disposed || image) return;
      image = candidate;
      stop();
      loading.replaceWith(image);
      onReady();
    } finally {
      if (image !== candidate) URL.revokeObjectURL(candidate.src);
    }
  }
  function askRoom() {
    clearTimeout(backup);
    if (disposed || image || copyRequested) return;
    copyRequested = true;
    label.textContent = "Получаем рисунок через комнату…";
    requestCopy(path);
  }
  async function download() {
    const controller = new AbortController();
    transfer = controller;
    const timeout = setTimeout(() => controller.abort(), 12_000);
    attempt++;
    try {
      const response = await fetch(server + path, {
        signal: controller.signal,
        cache: attempt === 1 ? "default" : "reload",
      });
      if (!response.ok) throw Error("Drawing unavailable");
      await decode(await response.blob());
    } catch {
      if (disposed || image || transfer !== controller) return;
      if (attempt === 2) askRoom();
      if (attempt < 4) {
        if (attempt === 1) label.textContent = "Повторяем загрузку…";
        nextTry = setTimeout(download, [400, 2500, 6000][attempt - 1]);
      }
    } finally {
      clearTimeout(timeout);
    }
  }
  function begin() {
    stop();
    retry.hidden = true;
    attempt = 0;
    copyRequested = false;
    label.textContent = "Загружаем рисунок…";
    // A stalled HTTP response must not prevent the independent socket request.
    backup = setTimeout(askRoom, 3000);
    showRetry = setTimeout(() => {
      label.textContent = "Рисунок пока не загрузился.";
      retry.hidden = false;
    }, 7000);
    void download();
  }
  retry.onclick = begin;
  begin();
  return {
    path,
    get ready() { return !!image; },
    get element() { return image ?? loading; },
    receive(bytes: Uint8Array) {
      if (image || disposed) return;
      void decode(new Blob([new Uint8Array(bytes)], { type: "image/png" }))
        .catch(() => { retry.hidden = false; });
    },
    dispose() {
      disposed = true;
      stop();
      if (image) URL.revokeObjectURL(image.src);
    },
  };
}
