/** Loads the PDF libraries only when a report is requested, keeping them out of the initial bundle. */
import type { StrInput } from "./strPdfGenerator";

export async function downloadStr(input: StrInput): Promise<string> {
  const { downloadStrPdf } = await import("./strPdfGenerator");
  return downloadStrPdf(input);
}
