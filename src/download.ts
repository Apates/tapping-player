/** Downloads the files of a network once and keeps them. The cache must not be named like the app's own, which are deleted with each release. */
export async function download(name: string, urls: string[], progress: (done: number) => void): Promise<Uint8Array[]> {
  const cache = await caches.open(name).catch(() => null);
  // An earlier version of the network would only take up space.
  for (const old of await cache?.keys() ?? []) if (!urls.includes(old.url)) await cache!.delete(old);
  const files: Uint8Array[] = [];
  for (const [i, url] of urls.entries()) {
    const kept = await cache?.match(url);
    if (kept) { files.push(new Uint8Array(await kept.arrayBuffer())); continue; }
    const response = await fetch(url);
    if (!response.ok || !response.body) throw new Error(`The download failed (${response.status}).`);
    const total = Number(response.headers.get('content-length'));
    const parts: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    for (const reader = response.body.getReader(); ;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      size += value.length;
      // The last file is by far the largest.
      if (total && i === urls.length - 1) progress(Math.min(1, size / total));
    }
    const blob = new Blob(parts);
    // Without room to keep it, it is downloaded again next time.
    await cache?.put(url, new Response(blob)).catch(() => {});
    files.push(new Uint8Array(await blob.arrayBuffer()));
  }
  return files;
}
