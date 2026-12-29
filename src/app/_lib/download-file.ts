/**
 * Posts `body` and saves the file the route answers under the name it gives. Resolves to null once the browser has the file,
 * or to a sentence that says why not. `callApi` reads one JSON body, so a file download is the one other place that calls
 * `fetch`.
 */
export async function downloadFile(url: string, body: unknown, fallbackName: string): Promise<string | null> {
  try {
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!response.ok) {
      const failure = (await response.json().catch(() => null)) as { error?: string } | null;
      return failure?.error ?? "The export did not finish. Try again.";
    }
    const file = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = file;
    link.download = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? fallbackName;
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(file);
    return null;
  } catch {
    return "The export did not finish. Check your connection and try again.";
  }
}
