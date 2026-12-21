import { toErrorMessage } from "@mdcz/shared/error";
import type {
  SubtitleApplyItem,
  SubtitleApplyResultItem,
  SubtitleCandidate,
  SubtitleScanItem,
} from "@mdcz/shared/toolTypes";
import {
  Badge,
  Button,
  Checkbox,
  cn,
  Input,
  Label,
  Progress,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@mdcz/ui";
import { Download, FolderOpen, Loader2, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { type Messages, useT } from "../../i18n";

const TOOL_INPUT_CLASS =
  "h-11 rounded-quiet-sm border-none bg-surface-low/90 px-4 shadow-none focus-visible:ring-2 focus-visible:ring-ring/30 transition-shadow";
const TOOL_PRIMARY_BUTTON_CLASS =
  "h-11 rounded-quiet-capsule bg-primary px-5 text-sm font-semibold text-primary-foreground hover:bg-primary/90 transition-colors inline-flex items-center justify-center gap-2";
const TOOL_SECONDARY_BUTTON_CLASS =
  "h-11 rounded-quiet-capsule bg-surface-low px-5 text-sm font-semibold text-foreground hover:bg-surface-raised/75 transition-colors inline-flex items-center justify-center gap-2";
const TOOL_SUBSECTION_CLASS = "space-y-4 rounded-quiet-lg bg-surface-low/90 p-4 md:p-5";
const TOOL_TABLE_SHELL_CLASS =
  "overflow-hidden rounded-quiet-lg bg-surface-floating/96 border border-black/5 dark:border-white/5";

type RowStatus = "idle" | "searching" | "found" | "none" | "error" | "downloading" | "done" | "failed";

type Row = {
  scan: SubtitleScanItem;
  query: string;
  candidates: SubtitleCandidate[];
  candidateId: string | null;
  status: RowStatus;
  /** A search or download error, or the path of the subtitle that was written. */
  detail: string | null;
};

const toRow = (scan: SubtitleScanItem): Row => ({
  scan,
  query: scan.query,
  candidates: [],
  candidateId: null,
  status: "idle",
  detail: null,
});

const toDownloadItem = (row: Row): SubtitleApplyItem | null => {
  const candidate = row.candidates.find((entry) => entry.id === row.candidateId);
  return candidate?.downloadUrl && candidate.lang
    ? { filePath: row.scan.filePath, lang: candidate.lang, downloadUrl: candidate.downloadUrl }
    : null;
};

const getStatusBadgeClass = (status: RowStatus): string => {
  switch (status) {
    case "searching":
    case "downloading":
      return "bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/20";
    case "found":
    case "done":
      return "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20";
    case "error":
    case "failed":
      return "bg-red-500/10 text-red-600 dark:text-red-400 border-red-500/20";
    default:
      return "bg-surface-raised text-muted-foreground border-transparent";
  }
};

const buildCandidateLabel = (candidate: SubtitleCandidate, t: Messages): string =>
  [
    candidate.name,
    candidate.lang ?? t.tools.subtitleNoChinese,
    t.tools.subtitleDownloads(candidate.downloads),
    candidate.sourceLanguage ? t.tools.subtitleSource(candidate.sourceLanguage) : null,
  ]
    .filter(Boolean)
    .join(" · ");

export interface SubtitleDownloaderWorkspaceDetailProps {
  onApply: (items: SubtitleApplyItem[]) => Promise<SubtitleApplyResultItem[]>;
  onBrowseDirectory?: () => Promise<string | null | undefined>;
  onScan: (directory: string) => Promise<SubtitleScanItem[]>;
  onSearch: (query: string) => Promise<SubtitleCandidate[]>;
}

export function SubtitleDownloaderWorkspaceDetail({
  onApply,
  onBrowseDirectory,
  onScan,
  onSearch,
}: SubtitleDownloaderWorkspaceDetailProps) {
  const t = useT();
  const [directory, setDirectory] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState<{ kind: "searching" | "downloading"; done: number; total: number } | null>(
    null,
  );
  const busy = progress !== null;
  const searching = progress?.kind === "searching";
  const downloading = progress?.kind === "downloading";

  const updateRow = (filePath: string, update: (row: Row) => Row) =>
    setRows((current) => current.map((row) => (row.scan.filePath === filePath ? update(row) : row)));

  const selectedRows = useMemo(() => rows.filter((row) => selectedPaths.has(row.scan.filePath)), [rows, selectedPaths]);
  const downloadableCount = selectedRows.filter((row) => toDownloadItem(row) !== null).length;
  const foundCount = rows.filter((row) => row.candidates.some((candidate) => candidate.downloadUrl)).length;
  const doneCount = rows.filter((row) => row.status === "done").length;
  const failedCount = rows.filter((row) => row.status === "failed").length;
  const allSelected = rows.length > 0 && selectedPaths.size === rows.length;
  const someSelected = selectedPaths.size > 0 && selectedPaths.size < rows.length;
  const progressPercent = progress ? Math.round((progress.done / Math.max(progress.total, 1)) * 100) : 0;

  const handleScan = async () => {
    // Clearing first keeps Search and Download from acting on the previous directory's rows while this scan runs.
    setRows([]);
    setSelectedPaths(new Set());
    setScanError(null);
    setScanning(true);
    try {
      const scanned = await onScan(directory.trim());
      setRows(scanned.map(toRow));
      setSelectedPaths(new Set(scanned.map((item) => item.filePath)));
    } catch (error) {
      setScanError(toErrorMessage(error));
    } finally {
      setScanning(false);
    }
  };

  const search = async (targets: Row[]) => {
    if (targets.length === 0) return;
    setProgress({ kind: "searching", done: 0, total: targets.length });
    for (const [index, target] of targets.entries()) {
      updateRow(target.scan.filePath, (row) => ({ ...row, status: "searching", detail: null }));
      let outcome: Pick<Row, "candidates" | "candidateId" | "status" | "detail">;
      try {
        const candidates = await onSearch(target.query.trim());
        outcome = {
          candidates,
          candidateId: candidates[0]?.id ?? null,
          status: candidates[0]?.downloadUrl ? "found" : "none",
          detail: null,
        };
      } catch (error) {
        outcome = { candidates: [], candidateId: null, status: "error", detail: toErrorMessage(error) };
      }
      updateRow(target.scan.filePath, (row) => ({ ...row, ...outcome }));
      setProgress({ kind: "searching", done: index + 1, total: targets.length });
    }
    setProgress(null);
  };

  const download = async (targets: Row[]) => {
    const items = targets.flatMap((row) => {
      const item = toDownloadItem(row);
      return item ? [item] : [];
    });
    if (items.length === 0) return;
    setProgress({ kind: "downloading", done: 0, total: items.length });
    for (const [index, item] of items.entries()) {
      updateRow(item.filePath, (row) => ({ ...row, status: "downloading", detail: null }));
      let result: SubtitleApplyResultItem;
      try {
        result = (await onApply([item]))[0] ?? {
          filePath: item.filePath,
          success: false,
          error: t.tools.noSubtitleResult,
        };
      } catch (error) {
        result = { filePath: item.filePath, success: false, error: toErrorMessage(error) };
      }
      updateRow(item.filePath, (row) => ({
        ...row,
        status: result.success ? "done" : "failed",
        detail: result.success ? (result.subtitlePath ?? null) : (result.error ?? null),
      }));
      setProgress({ kind: "downloading", done: index + 1, total: items.length });
    }
    setProgress(null);
  };

  // A row's candidates belong to the query they answered, so editing the query discards them.
  const handleQueryChange = (filePath: string, query: string) =>
    updateRow(filePath, (row) => ({
      ...row,
      query,
      candidates: [],
      candidateId: null,
      status: "idle",
      detail: null,
    }));

  const toggleRow = (filePath: string) =>
    setSelectedPaths((current) => {
      const next = new Set(current);
      if (next.has(filePath)) next.delete(filePath);
      else next.add(filePath);
      return next;
    });

  const browseDirectory = async () => {
    const selected = await onBrowseDirectory?.();
    if (selected) setDirectory(selected);
  };

  const statCards = [
    { label: t.tools.subtitleMissing, value: rows.length, className: "text-foreground" },
    { label: t.tools.selected, value: selectedRows.length, className: "text-primary" },
    { label: t.tools.subtitleFound, value: foundCount, className: "text-foreground" },
    ...(doneCount + failedCount > 0
      ? [
          { label: t.tools.subtitleStatus.done, value: doneCount, className: "text-emerald-600 dark:text-emerald-400" },
          { label: t.common.failed, value: failedCount, className: "text-red-600 dark:text-red-400" },
        ]
      : []),
  ];

  return (
    <div className="space-y-6">
      <div className={TOOL_SUBSECTION_CLASS}>
        <Label
          htmlFor="subtitle-download-dir"
          className="text-[11px] font-semibold uppercase tracking-[0.16em] text-muted-foreground"
        >
          {t.tools.targetDirectory}
        </Label>
        <div className="flex flex-col gap-3 sm:flex-row">
          <Input
            id="subtitle-download-dir"
            value={directory}
            onChange={(event) => setDirectory(event.target.value)}
            placeholder={t.tools.batchTranslateDirPlaceholder}
            className={cn(TOOL_INPUT_CLASS, "flex-1")}
          />
          {onBrowseDirectory ? (
            <Button
              type="button"
              variant="secondary"
              className={cn(TOOL_SECONDARY_BUTTON_CLASS, "sm:w-auto px-4")}
              onClick={browseDirectory}
            >
              <FolderOpen className="h-4 w-4" />
              <span>{t.tools.browseDirectory}</span>
            </Button>
          ) : null}
        </div>
        <p className="text-xs leading-6 text-muted-foreground">{t.tools.subtitleScanNote}</p>
      </div>

      <div className="flex flex-col gap-3 sm:flex-row">
        <Button
          variant="secondary"
          onClick={() => void handleScan()}
          disabled={scanning || busy || !directory.trim()}
          className={cn(TOOL_SECONDARY_BUTTON_CLASS, "flex-1")}
        >
          {scanning ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
          <span>{scanning ? t.tools.scanning : t.tools.scanMissingSubtitles}</span>
        </Button>
        <Button
          variant="secondary"
          onClick={() => void search(selectedRows)}
          disabled={busy || scanning || selectedRows.length === 0}
          className={cn(TOOL_SECONDARY_BUTTON_CLASS, "flex-1")}
        >
          {searching ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
          <span>
            {searching && progress
              ? t.tools.searchingSubtitlesProgress(progress.done, progress.total)
              : t.tools.searchSubtitlesSelected(selectedRows.length)}
          </span>
        </Button>
        <Button
          onClick={() => void download(selectedRows)}
          disabled={busy || scanning || downloadableCount === 0}
          className={cn(TOOL_PRIMARY_BUTTON_CLASS, "flex-1")}
        >
          {downloading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
          <span>
            {downloading && progress
              ? t.tools.downloadingSubtitlesProgress(progress.done, progress.total)
              : t.tools.downloadSubtitlesSelected(downloadableCount)}
          </span>
        </Button>
      </div>
      {scanError ? <p className="break-all text-sm text-destructive">{scanError}</p> : null}

      {progress ? (
        <div className={TOOL_SUBSECTION_CLASS}>
          <div className="flex items-center justify-between gap-2 text-xs font-semibold text-muted-foreground">
            <span>
              {progress.kind === "searching" ? t.tools.searchingSubtitles : t.tools.downloadingSubtitles} (
              {progress.done}/{progress.total})
            </span>
            <span className="font-mono">{progressPercent}%</span>
          </div>
          <Progress value={progressPercent} className="h-2 bg-surface-floating" />
        </div>
      ) : null}

      <div className="flex w-full flex-wrap gap-3 md:flex-nowrap">
        {statCards.map((card) => (
          <div key={card.label} className="flex-1 min-w-[120px] rounded-quiet-lg bg-surface-low/90 p-3.5 space-y-1">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{card.label}</div>
            <div className={cn("text-lg font-bold font-mono", card.className)}>{card.value}</div>
          </div>
        ))}
      </div>

      <div className={TOOL_TABLE_SHELL_CLASS}>
        <div className="max-h-[440px] overflow-y-auto">
          <table className="w-full text-xs border-collapse">
            <thead className="sticky top-0 bg-surface-low/95 backdrop-blur-sm z-10 shadow-sm">
              <tr className="text-muted-foreground border-b border-black/5 dark:border-white/5">
                <th className="w-12 px-4 py-3 text-left">
                  <Checkbox
                    checked={someSelected ? "indeterminate" : allSelected}
                    disabled={rows.length === 0 || scanning || busy}
                    onCheckedChange={() =>
                      setSelectedPaths(allSelected ? new Set() : new Set(rows.map((row) => row.scan.filePath)))
                    }
                  />
                </th>
                {[
                  ["w-28", t.tools.movieCode],
                  ["", t.tools.title],
                  ["w-64", t.tools.subtitleQuery],
                  ["w-72", t.tools.subtitleCandidate],
                  ["w-40", t.tools.status],
                ].map(([width, label]) => (
                  <th
                    key={label}
                    className={cn("px-4 py-3 text-left font-semibold uppercase tracking-[0.16em]", width)}
                  >
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-black/5 dark:divide-white/5">
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-16 text-center text-muted-foreground">
                    <div className="flex flex-col items-center justify-center gap-2">
                      <Search className="h-8 w-8 opacity-40" />
                      <p className="text-sm font-medium">{t.tools.noMissingSubtitles}</p>
                      <p className="text-xs text-muted-foreground">{t.tools.noMissingSubtitlesHelp}</p>
                    </div>
                  </td>
                </tr>
              ) : (
                rows.map((row) => (
                  <tr key={row.scan.filePath} className="transition-colors hover:bg-surface-low/45">
                    <td className="px-4 py-3">
                      <Checkbox
                        checked={selectedPaths.has(row.scan.filePath)}
                        disabled={scanning || busy}
                        onCheckedChange={() => toggleRow(row.scan.filePath)}
                      />
                    </td>
                    <td className="px-4 py-3 font-mono font-medium">{row.scan.number || "-"}</td>
                    <td className="max-w-64 truncate px-4 py-3 font-medium text-foreground" title={row.scan.filePath}>
                      {row.scan.title}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2">
                        <Input
                          aria-label={t.tools.subtitleQuery}
                          value={row.query}
                          onChange={(event) => handleQueryChange(row.scan.filePath, event.target.value)}
                          disabled={busy}
                          placeholder={t.tools.subtitleQueryPlaceholder}
                          className="h-9 min-w-0 flex-1"
                        />
                        <Button
                          type="button"
                          variant="secondary"
                          size="icon"
                          aria-label={t.tools.searchSubtitles}
                          disabled={busy || !row.query.trim()}
                          onClick={() => void search([row])}
                        >
                          <Search className="h-4 w-4" />
                        </Button>
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      {row.candidates.length === 0 ? (
                        <span className="text-muted-foreground">-</span>
                      ) : (
                        <Select
                          value={row.candidateId ?? ""}
                          onValueChange={(value) =>
                            updateRow(row.scan.filePath, (current) => ({ ...current, candidateId: value }))
                          }
                          disabled={busy}
                        >
                          <SelectTrigger size="sm" className="w-full" aria-label={t.tools.subtitleCandidate}>
                            <SelectValue placeholder={t.tools.subtitleNoChinese} />
                          </SelectTrigger>
                          <SelectContent>
                            {row.candidates.map((candidate) => (
                              <SelectItem key={candidate.id} value={candidate.id} disabled={!candidate.downloadUrl}>
                                {buildCandidateLabel(candidate, t)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <div className="space-y-1">
                        <Badge
                          variant="outline"
                          className={cn(
                            "rounded-quiet-capsule px-2.5 py-0.5 text-[11px] font-medium border",
                            getStatusBadgeClass(row.status),
                          )}
                        >
                          {t.tools.subtitleStatus[row.status]}
                        </Badge>
                        {row.detail ? (
                          <div className="text-[11px] font-medium leading-tight max-w-xs break-words text-muted-foreground">
                            {row.detail}
                          </div>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
