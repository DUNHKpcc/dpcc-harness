import {
  useState,
  useRef,
  useCallback,
  useMemo,
  memo,
  lazy,
  Suspense,
  type KeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowUp,
  Loader2,
  Mic,
  MicOff,
  Paperclip,
  Plus,
  Square,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type {
  ImageAttachment,
  FileAttachment,
  FileReference,
  GrabbedElement,
  ContextUsage,
  InstalledAgent,
  ACPConfigOption,
  AcpPermissionBehavior,
  EngineId,
  SlashCommand,
} from "@/types";
import { isPccRemoteAgentId } from "@shared/types/pcc-remote";
import { BOTTOM_CHAT_MAX_WIDTH_CLASS } from "@/lib/layout/constants";
import { useSpeechRecognition } from "@/hooks/useSpeechRecognition";
import { isImeComposing } from "@/lib/utils";
// Lazy-loaded: the annotation editor pulls in konva/react-konva (~10MB) and is
// only needed when the user edits an attached screenshot. Keep it out of the
// startup path since InputBar is permanently mounted at the bottom of the chat.
const ImageAnnotationEditor = lazy(() =>
  import("@/components/ImageAnnotationEditor").then((m) => ({
    default: m.ImageAnnotationEditor,
  })),
);
import { TOOLBAR_BTN } from "./constants";
import {
  readFileAsBase64,
  isAcceptedImage,
  insertTextAtCursor,
  hasMeaningfulText,
  stripVoicePlaceholderText,
  extractEditableContent,
  getAvailableSlashCommands,
  isClearCommandText,
  parseDroppedUrls,
  buildFileReferenceMessage,
  splitComposerFiles,
} from "./input-bar-utils";
import { ContextGauge } from "./ContextGauge";
import { AttachmentPreview } from "./AttachmentPreview";
import { EnginePickerDropdown } from "./EnginePickerDropdown";
import { ModelThinkingDropdown } from "./ModelThinkingDropdown";
import { AcpBehaviorDropdown } from "./EngineControls";
import { MentionPicker } from "./MentionPicker";
import { useMentionAutocomplete } from "./useMentionAutocomplete";
import { CommandPicker } from "./CommandPicker";
import { useCommandAutocomplete } from "./CommandPicker";
import { createLegacyPiContextSnapshot } from "@/lib/pi-context-bridge";
import { usePiContextSnapshots } from "@/lib/pi-context-store";

export interface InputBarProps {
  onSend: (text: string, images?: ImageAttachment[], displayText?: string, fileReferences?: FileReference[]) => void;
  onClear?: () => void | Promise<void>;
  onStop: () => void;
  isProcessing: boolean;
  projectPath?: string;
  /** Session identity used to read Pi context snapshots without starting a runtime. */
  contextSessionId?: string | null;
  contextUsage?: ContextUsage | null;
  isCompacting?: boolean;
  /** The current session uses the protected built-in Pi context bridge. */
  hasPiContextInspector?: boolean;
  onCompact?: () => void;
  /** Replaces the current chat content with the session's context inspector. */
  onOpenContextInspector?: () => void;
  agents?: InstalledAgent[];
  selectedAgent?: InstalledAgent | null;
  onAgentChange?: (agent: InstalledAgent | null) => void;
  /** Slash commands available for the current engine session */
  slashCommands?: SlashCommand[];
  acpConfigOptions?: ACPConfigOption[];
  acpConfigOptionsLoading?: boolean;
  acpConfigOptionsDormant?: boolean;
  onACPConfigChange?: (configId: string, value: string) => void;
  acpPermissionBehavior?: AcpPermissionBehavior;
  onAcpPermissionBehaviorChange?: (behavior: AcpPermissionBehavior) => void;
  /** Non-null when session is active (not draft) -- engine is locked and cross-engine agents show "Opens new chat" */
  lockedEngine?: EngineId | null;
  /** Non-null when an ACP session is active -- switching to a different ACP agent opens new chat */
  lockedAgentId?: string | null;
  /** Existing persisted sessions can be displayed without owning a live runtime. */
  readOnlyReason?: "legacy" | "invalid" | null;
  /** Number of messages currently queued for sending */
  queuedCount?: number;
  /** Grabbed elements from browser inspector, displayed as context cards */
  grabbedElements?: GrabbedElement[];
  /** Remove a grabbed element by ID */
  onRemoveGrabbedElement?: (id: string) => void;
  /** Open ACP Agents settings */
  onManageACPs?: () => void;
}

export const InputBar = memo(function InputBar({
  onSend,
  onClear,
  onStop,
  isProcessing,
  projectPath,
  contextSessionId,
  contextUsage,
  isCompacting,
  hasPiContextInspector = false,
  onCompact,
  onOpenContextInspector,
  agents,
  selectedAgent,
  onAgentChange,
  slashCommands,
  acpConfigOptions,
  acpConfigOptionsLoading,
  acpConfigOptionsDormant,
  onACPConfigChange,
  acpPermissionBehavior,
  onAcpPermissionBehaviorChange,
  lockedEngine,
  lockedAgentId,
  readOnlyReason,
  queuedCount = 0,
  grabbedElements,
  onRemoveGrabbedElement,
  onManageACPs,
}: InputBarProps) {
  const { t } = useTranslation("input");
  // ── Core state ──
  const [hasContent, setHasContent] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [attachments, setAttachments] = useState<ImageAttachment[]>([]);
  const [fileAttachments, setFileAttachments] = useState<FileAttachment[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [editingAttachment, setEditingAttachment] = useState<ImageAttachment | null>(null);
  const [nativeCommandMenu, setNativeCommandMenu] = useState<"model" | null>(null);

  const piContextSnapshots = usePiContextSnapshots(contextSessionId);
  const legacyContextSnapshot = useMemo(
    () => contextUsage ? createLegacyPiContextSnapshot(contextUsage) : null,
    [contextUsage],
  );
  const contextInspectorSnapshots = useMemo(
    () => piContextSnapshots.length > 0
      ? piContextSnapshots
      : legacyContextSnapshot ? [legacyContextSnapshot] : [],
    [legacyContextSnapshot, piContextSnapshots],
  );
  const latestPiContextSnapshot = piContextSnapshots[piContextSnapshots.length - 1] ?? null;

  // Deep folder confirmation
  const [showDeepFolderConfirm, setShowDeepFolderConfirm] = useState(false);
  const [deepFolderInfo, setDeepFolderInfo] = useState<{
    fileCount: number;
    totalSize: number;
    estimatedTokens: number;
    warnings: string[];
  } | null>(null);
  const pendingSendRef = useRef<(() => Promise<void>) | null>(null);

  const editableRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const hasContentRef = useRef(false);
  const setComposerHasContent = useCallback((nextHasContent: boolean) => {
    if (hasContentRef.current === nextHasContent) return;
    hasContentRef.current = nextHasContent;
    setHasContent(nextHasContent);
  }, []);

  // Voice dictation
  const speech = useSpeechRecognition({
    onResult: (text) => {
      insertTextAtCursor(editableRef.current, text);
      if (hasMeaningfulText(text)) setComposerHasContent(true);
    },
  });

  // ── Derived engine state ──
  const activeEngine = lockedEngine ?? selectedAgent?.engine ?? "acp";
  const isACPAgent = activeEngine === "acp";
  const effectiveReadOnlyReason = readOnlyReason ?? (!isACPAgent ? "legacy" : null);
  const isReadOnly = effectiveReadOnlyReason !== null;
  const isRuntimeACP = isACPAgent && !isReadOnly;
  const isAwaitingAcpOptions = isRuntimeACP && !!acpConfigOptionsLoading;

  const availableSlashCommands = useMemo(
    () => getAvailableSlashCommands(slashCommands ?? []),
    [slashCommands],
  );
  const commandAgent = useMemo(() => {
    const activeAgentId = lockedAgentId ?? selectedAgent?.id;
    if (!activeAgentId) return null;
    return agents?.find((agent) => agent.id === activeAgentId)
      ?? (selectedAgent?.id === activeAgentId ? selectedAgent : null);
  }, [agents, lockedAgentId, selectedAgent]);

  // ── Mention & command autocomplete ──

  const mention = useMentionAutocomplete({ projectPath, editableRef });
  const command = useCommandAutocomplete({
    availableSlashCommands,
    editableRef,
    commandAgent,
  });

  // ── Composer lifecycle ──

  const clearComposer = useCallback(
    (el: HTMLDivElement) => {
      el.innerHTML = "";
      setComposerHasContent(false);
      setAttachments([]);
      setFileAttachments([]);
      mention.closeMentions();
      command.setShowCommands(false);
    },
    [mention.closeMentions, command.setShowCommands, setComposerHasContent],
  );

  // ── Image attachments ──

  const addImageFiles = useCallback(async (files: FileList | globalThis.File[]) => {
    const validFiles = Array.from(files).filter(isAcceptedImage);
    if (validFiles.length === 0) return;

    const newAttachments: ImageAttachment[] = [];
    for (const file of validFiles) {
      const { data, mediaType } = await readFileAsBase64(file);
      newAttachments.push({
        id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        data,
        mediaType,
        fileName: file.name,
      });
    }
    setAttachments((prev) => [...prev, ...newAttachments]);
  }, []);

  const removeAttachment = useCallback((id: string) => {
    setAttachments((prev) => prev.filter((a) => a.id !== id));
  }, []);

  // ── File attachments (non-image files dropped onto the input) ──

  const addFileAttachments = useCallback((files: globalThis.File[]) => {
    if (files.length === 0) return;
    const newOnes: FileAttachment[] = files.map((f) => {
      // webUtils.getPathForFile exposed via preload; returns "" if the File
      // wasn't sourced from a real disk path (e.g. clipboard-synthesised File).
      const resolvedPath = window.claude.getDroppedFilePath(f);
      return {
        id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        path: resolvedPath,
        fileName: f.name,
        size: f.size,
      };
    });
    // Drop entries we couldn't resolve a path for -- without an absolute path
    // we can't read the file at send-time.
    const valid = newOnes.filter((f) => f.path);
    if (valid.length === 0) return;
    setFileAttachments((prev) => [...prev, ...valid]);

    // File.size for a dropped directory is platform-dependent (0 on Windows,
    // often the directory inode size on macOS). Resolve every disk path to
    // distinguish folders and calculate their contents asynchronously.
    void Promise.all(
      valid.map(async (file) => {
        try {
          const sizeInfo = await window.claude.calculateFileSize(file.path);
          return sizeInfo.error ? null : { id: file.id, size: sizeInfo.totalSize, isDirectory: sizeInfo.isDirectory };
        } catch {
          return null;
        }
      }),
    ).then((updates) => {
      const infoById = new Map(
        updates
          .filter((update): update is { id: string; size: number; isDirectory: boolean } => update !== null)
          .map((update) => [update.id, update]),
      );
      if (infoById.size === 0) return;
      setFileAttachments((current) => current.map((file) => {
        const info = infoById.get(file.id);
        return info ? { ...file, size: info.size, isDirectory: info.isDirectory } : file;
      }));
    });
  }, []);

  const removeFileAttachment = useCallback((id: string) => {
    setFileAttachments((prev) => prev.filter((a) => a.id !== id));
  }, []);

  // ── Send flow ──

  const performSend = useCallback(
    async (
      el: HTMLDivElement,
      fullText: string,
      mentionPaths: string[],
      deepMentionPaths: Set<string>,
      hasGrabs: boolean,
    ) => {
      const trimmed = fullText.trim();
      const currentImages = attachments.length > 0 ? [...attachments] : undefined;
      const fileReferences: FileReference[] = fileAttachments.map((att) => ({
        name: att.fileName,
        path: att.path,
      }));
      const contextParts: string[] = [];
      const grabbedElementDisplayTokens: string[] = [];
      let hasContext = false;

      // File mentions -> <file>/<folder> context blocks
      if (mentionPaths.length > 0 && projectPath) {
        setIsSending(true);
        try {
          const fileResults = await window.claude.files.readMultiple(
            projectPath,
            mentionPaths,
            deepMentionPaths,
          );

          for (const result of fileResults) {
            if (result.error) {
              contextParts.push(
                `<file path="${result.path}">\n[Error: ${result.error}]\n</file>`,
              );
            } else if (result.isDir && result.tree) {
              contextParts.push(
                `<folder path="${result.path}">\n${result.tree}\n</folder>`,
              );
            } else if (!result.isDir && result.content !== undefined) {
              contextParts.push(
                `<file path="${result.path}">\n${result.content}\n</file>`,
              );
            }
          }
          hasContext = true;
        } finally {
          setIsSending(false);
        }
      }

      // Grabbed elements -> <element> context blocks
      if (hasGrabs && grabbedElements) {
        const esc = (s: string) =>
          s
            .replace(/&/g, "&amp;")
            .replace(/"/g, "&quot;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;");
        const compact = (s: string) => s.trim().replace(/\s+/g, " ");

        for (const ge of grabbedElements) {
          const browserRef = [
            `<${ge.tag}>`,
            ge.attributes?.id ? `#${ge.attributes.id}` : "",
            ge.classes?.length ? `.${ge.classes.slice(0, 2).join(".")}` : "",
            ge.textContent
              ? ` ${compact(ge.textContent).slice(0, 40)}`
              : "",
          ]
            .join("")
            .replace(/\]/g, "");
          grabbedElementDisplayTokens.push(`[[element:${browserRef}]]`);

          const attrs = Object.entries(ge.attributes)
            .map(([k, v]) => `  ${k}="${esc(v)}"`)
            .join("\n");
          const styles = Object.entries(ge.computedStyles)
            .map(([k, v]) => `  ${k}: ${v}`)
            .join("\n");

          contextParts.push(
            `<element tag="${esc(ge.tag)}" selector="${esc(ge.selector)}" url="${esc(ge.url)}">` +
              `\nClasses: ${ge.classes.join(" ") || "(none)"}` +
              (attrs ? `\nAttributes:\n${attrs}` : "") +
              (ge.textContent
                ? `\nText content: ${ge.textContent}`
                : "") +
              (styles ? `\nComputed styles:\n${styles}` : "") +
              `\nHTML:\n${ge.outerHTML}` +
              `\n</element>`,
          );
        }
        hasContext = true;
      }

      const messageText = fileReferences.length > 0
        ? buildFileReferenceMessage(trimmed, fileReferences)
        : trimmed;
      const displayBase = trimmed;
      const displayText =
        grabbedElementDisplayTokens.length > 0
          ? `${displayBase}${displayBase ? "\n\n" : ""}${grabbedElementDisplayTokens.join(" ")}`
          : displayBase;
      const refsForSend = fileReferences.length > 0 ? fileReferences : undefined;

      if (hasContext) {
        const contextBlock = contextParts.join("\n\n");
        const fullMessage = contextBlock
          ? `${contextBlock}\n\n${messageText}`
          : messageText;
        onSend(fullMessage, currentImages, displayText, refsForSend);
      } else {
        onSend(messageText, currentImages, refsForSend ? displayText : undefined, refsForSend);
      }

      clearComposer(el);
    },
    [attachments, fileAttachments, projectPath, onSend, clearComposer, grabbedElements],
  );

  const handleSend = useCallback(async () => {
    const el = editableRef.current;
    if (!el) return;

    const { text: fullText, mentionPaths, deepMentionPaths } =
      extractEditableContent(el);
    const trimmed = fullText.trim();
    const hasGrabs = (grabbedElements?.length ?? 0) > 0;
    if (
      isReadOnly ||
      isAwaitingAcpOptions ||
      (!trimmed && attachments.length === 0 && fileAttachments.length === 0 && !hasGrabs) ||
      isSending
    )
      return;

    if (isClearCommandText(trimmed)) {
      try {
        await onClear?.();
      } finally {
        clearComposer(el);
      }
      return;
    }

    // Check if we need to warn about deep folder size
    if (deepMentionPaths.size > 0 && projectPath) {
      try {
        const sizeInfo = await window.claude.files.calculateDeepSize(
          projectPath,
          Array.from(deepMentionPaths),
        );

        if (sizeInfo.estimatedTokens > 50_000) {
          setDeepFolderInfo(sizeInfo);
          setShowDeepFolderConfirm(true);
          pendingSendRef.current = async () => {
            await performSend(
              el,
              fullText,
              mentionPaths,
              deepMentionPaths,
              hasGrabs,
            );
          };
          return;
        }
      } catch (err) {
        console.error("Failed to calculate deep folder size:", err);
      }
    }

    await performSend(el, fullText, mentionPaths, deepMentionPaths, hasGrabs);
  }, [
    attachments,
    fileAttachments,
    isAwaitingAcpOptions,
    isReadOnly,
    isSending,
    projectPath,
    onClear,
    grabbedElements,
    performSend,
    clearComposer,
  ]);

  const handleDeepFolderConfirm = useCallback(async () => {
    if (pendingSendRef.current) {
      await pendingSendRef.current();
      pendingSendRef.current = null;
    }
    setShowDeepFolderConfirm(false);
    setDeepFolderInfo(null);
  }, []);

  // ── Keyboard handling ──

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // IME composition guard: while the user is composing a non-Latin character
    // (Chinese / Japanese / Korean), Enter/Space/etc. are commit keys for the
    // IME candidate window, not application shortcuts. Let the browser handle
    // them and bail out so we don't send the message or trigger picker actions
    // before the composition has been committed to the input.
    if (isImeComposing(e)) {
      return;
    }

    // Slash command picker keyboard navigation
    if (command.showCommands && command.cmdResults.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        command.setCommandIndex(
          (prev) => (prev + 1) % command.cmdResults.length,
        );
        requestAnimationFrame(() => {
          command.commandListRef.current
            ?.querySelector("[data-active=true]")
            ?.scrollIntoView({ block: "nearest" });
        });
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        command.setCommandIndex(
          (prev) =>
            (prev - 1 + command.cmdResults.length) %
            command.cmdResults.length,
        );
        requestAnimationFrame(() => {
          command.commandListRef.current
            ?.querySelector("[data-active=true]")
            ?.scrollIntoView({ block: "nearest" });
        });
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const didInsert = command.selectCommand(
          command.cmdResults[command.commandIndex],
        );
        if (didInsert) {
          setComposerHasContent(true);
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        command.setShowCommands(false);
        return;
      }
    }

    // Mention picker keyboard navigation
    if (mention.showMentions && mention.results.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        mention.setMentionIndex(
          (prev) => (prev + 1) % mention.results.length,
        );
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        mention.setMentionIndex(
          (prev) =>
            (prev - 1 + mention.results.length) % mention.results.length,
        );
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const didInsert = mention.selectMention(
          mention.results[mention.mentionIndex],
        );
        if (didInsert) {
          setComposerHasContent(true);
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        mention.closeMentions();
        return;
      }
    }

    if (e.key === "Enter" && e.shiftKey) {
      e.preventDefault();
      document.execCommand("insertLineBreak");
      return;
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (!isSending && !isAwaitingAcpOptions) {
        handleSend();
      }
    }
  };

  // ── Input detection (@ mentions, / commands, content changes) ──

  const handleEditableInput = useCallback(
    (e: React.FormEvent<HTMLDivElement>) => {
      const el = editableRef.current;
      if (!el) return;

      const hasMentionChip =
        el.querySelector("[data-mention-path]") !== null;
      const rawText = el.textContent ?? "";
      const sanitizedText = stripVoicePlaceholderText(rawText);
      if (!hasMentionChip && sanitizedText !== rawText) {
        el.textContent = sanitizedText;
        const selection = window.getSelection();
        if (selection) {
          const range = document.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          selection.removeAllRanges();
          selection.addRange(range);
        }
      }

      const nativeEvent = e.nativeEvent;
      const inputType =
        nativeEvent instanceof InputEvent ? nativeEvent.inputType : "";
      const shouldRecomputeHasContent =
        sanitizedText !== rawText ||
        !hasContentRef.current ||
        inputType.startsWith("delete") ||
        inputType === "historyUndo" ||
        inputType === "historyRedo";

      if (shouldRecomputeHasContent) {
        const hasText = hasMeaningfulText(sanitizedText);
        const nextHasContent = hasText || hasMentionChip;
        setComposerHasContent(nextHasContent);
      } else if (!hasContentRef.current) {
        setComposerHasContent(true);
      }

      // Detect @ and / triggers
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) {
        if (mention.showMentions) mention.closeMentions();
        if (command.showCommands) command.setShowCommands(false);
        return;
      }

      const range = sel.getRangeAt(0);
      const node = range.startContainer;

      // Mention detection
      mention.detectMentionTrigger(node, range.startOffset);

      // Slash command detection
      command.detectCommandTrigger(sanitizedText);
    },
    [mention, command, setComposerHasContent],
  );

  // ── Paste / drag-drop handlers ──

  const handlePaste = useCallback(
    (e: React.ClipboardEvent<HTMLDivElement>) => {
      const items = e.clipboardData?.items;
      if (items) {
        const imageFiles: globalThis.File[] = [];
        for (const item of items) {
          const file = item.kind === "file" ? item.getAsFile() : null;
          if (file && isAcceptedImage(file)) {
            imageFiles.push(file);
          }
        }
        if (imageFiles.length > 0) {
          e.preventDefault();
          addImageFiles(imageFiles);
          return;
        }
      }

      e.preventDefault();
      const text = e.clipboardData.getData("text/plain");
      if (!hasContentRef.current && text.length > 0) {
        setComposerHasContent(true);
      }
      insertTextAtCursor(editableRef.current, text);
    },
    [addImageFiles, setComposerHasContent],
  );

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (isReadOnly) return;
    setIsDragging(true);
  }, [isReadOnly]);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (
      e.currentTarget === e.target ||
      !e.currentTarget.contains(e.relatedTarget as Node)
    ) {
      setIsDragging(false);
    }
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setIsDragging(false);
      if (isReadOnly) return;

      const dt = e.dataTransfer;
      if (!dt) return;

      const droppedFiles = dt.files && dt.files.length > 0
        ? Array.from(dt.files)
        : [];

      // 1. URLs / hyperlinks (with no accompanying files) → insert as plain
      //    text at the cursor. The agent can WebFetch them as needed.
      if (droppedFiles.length === 0) {
        const urls = parseDroppedUrls(
          dt.getData("text/uri-list"),
          dt.getData("text/plain"),
        );
        if (urls.length > 0) {
          insertTextAtCursor(editableRef.current, urls.join(" "));
          setComposerHasContent(true);
        }
        return;
      }

      // 2. Files: split into images (inlined as base64 attachments for the
      //    SDK) vs. other files (sent as local path references).
      const { imageFiles, otherFiles } = splitComposerFiles(droppedFiles);
      if (imageFiles.length > 0) addImageFiles(imageFiles);
      if (otherFiles.length > 0) addFileAttachments(otherFiles);
    },
    [addImageFiles, addFileAttachments, isReadOnly, setComposerHasContent],
  );

  const handleFileInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      if (e.target.files) {
        const { imageFiles, otherFiles } = splitComposerFiles(e.target.files);
        if (imageFiles.length > 0) addImageFiles(imageFiles);
        if (otherFiles.length > 0) addFileAttachments(otherFiles);
      }
      e.target.value = "";
    },
    [addImageFiles, addFileAttachments],
  );

  // ── Placeholder text ──

  const placeholderText = isCompacting
    ? t("placeholder.compacting")
    : effectiveReadOnlyReason === "invalid"
      ? t("placeholder.invalidSession")
      : isReadOnly
        ? t("placeholder.readOnly")
        : isAwaitingAcpOptions
          ? t("placeholder.loadingAgentOptions")
          : isProcessing
            ? t("placeholder.responding", { name: selectedAgent?.name ?? "Pi" })
            : availableSlashCommands.length > 0
              ? t("placeholder.askWithCommands")
              : t("placeholder.ask");

  // ── Send button disabled state ──

  const sendDisabled =
    isReadOnly ||
    isAwaitingAcpOptions ||
    ((!hasContent &&
      attachments.length === 0 &&
      fileAttachments.length === 0 &&
      (!grabbedElements || grabbedElements.length === 0)) ||
      isSending);

  return (
    <div className={`mx-auto w-full px-4 pb-4 ${BOTTOM_CHAT_MAX_WIDTH_CLASS}`}>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        disabled={isReadOnly}
        className="hidden"
        onChange={handleFileInputChange}
      />
      <div
        className="pointer-events-auto flex flex-col gap-2"
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {mention.showMentions && (
          <MentionPicker
            results={mention.results}
            mentionIndex={mention.mentionIndex}
            mentionListRef={mention.mentionListRef}
            onSelect={(entry) => {
              const didInsert = mention.selectMention(entry);
              if (didInsert) {
                setComposerHasContent(true);
              }
            }}
            onHover={mention.setMentionIndex}
          />
        )}

        {command.showCommands && (
          <CommandPicker
            cmdResults={command.cmdResults}
            commandIndex={command.commandIndex}
            commandListRef={command.commandListRef}
            commandAgent={commandAgent}
            onSelect={(cmd) => {
              const didInsert = command.selectCommand(cmd);
              if (didInsert) {
                setComposerHasContent(true);
              }
            }}
            onHover={command.setCommandIndex}
          />
        )}

        <div
          className={`rounded-2xl border bg-foreground/[0.035] dark:bg-white/[0.06] shadow-[0_2px_12px_-3px_rgba(0,0,0,0.06),0_8px_24px_-8px_rgba(0,0,0,0.04)] backdrop-blur-xl ring-1 ring-inset ring-white/[0.06] transition-all duration-200 ease-out focus-within:shadow-[0_2px_16px_-3px_rgba(0,0,0,0.08),0_12px_32px_-8px_rgba(0,0,0,0.06)] dark:shadow-[0_2px_12px_-3px_rgba(0,0,0,0.35),0_8px_24px_-8px_rgba(0,0,0,0.2)] dark:focus-within:shadow-[0_2px_16px_-3px_rgba(0,0,0,0.4),0_12px_32px_-8px_rgba(0,0,0,0.25)] ${
          isDragging
            ? "border-primary/50 bg-primary/5 ring-primary/25"
            : speech.isListening
              ? "border-red-400/40 ring-red-400/20"
              : "border-border/35 focus-within:border-primary/40"
        }`}
        >
          {/* Input area -- contentEditable with inline chip support */}
          <div
            className="relative px-5 pt-4 pb-2.5"
            onClick={() => editableRef.current?.focus()}
          >
            {!hasContent && (
              <div className="pointer-events-none absolute inset-0 flex items-start px-5 pt-4 pb-2.5 text-sm text-muted-foreground/35 select-none">
                {placeholderText}
              </div>
            )}
            <div
              ref={editableRef}
              contentEditable={!isReadOnly}
              onInput={handleEditableInput}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              className={`min-h-[24px] max-h-[200px] overflow-y-auto text-[14.5px] leading-relaxed outline-none whitespace-pre-wrap wrap-break-word ${
                isAwaitingAcpOptions
                  ? "cursor-wait text-muted-foreground/60"
                  : "text-foreground"
              }`}
              role="textbox"
              aria-multiline="true"
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              data-gramm="false"
              aria-disabled={isReadOnly || isAwaitingAcpOptions}
              suppressContentEditableWarning
            />
          </div>

        {/* Attachment & grabbed element previews */}
        <AttachmentPreview
          attachments={attachments}
          onRemoveAttachment={removeAttachment}
          onEditAttachment={setEditingAttachment}
          fileAttachments={fileAttachments}
          onRemoveFileAttachment={removeFileAttachment}
          grabbedElements={grabbedElements ?? []}
          onRemoveGrabbedElement={onRemoveGrabbedElement ?? (() => {})}
        />

        {editingAttachment && (
          <Suspense fallback={null}>
            <ImageAnnotationEditor
              image={editingAttachment}
              open={!!editingAttachment}
              onOpenChange={(isOpen) => {
                if (!isOpen) setEditingAttachment(null);
              }}
              onSave={(updated) => {
                setAttachments((prev) =>
                  prev.map((a) => (a.id === updated.id ? updated : a)),
                );
                setEditingAttachment(null);
              }}
            />
          </Suspense>
        )}

        {/* Bottom toolbar */}
        <div className="mx-4 flex items-center gap-1.5 border-t border-border/[0.08] px-1 pt-2 pb-2.5">
          {/* Left controls */}
          <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto scrollbar-none">
            <Button
              variant="ghost"
              size="xs"
              className={TOOLBAR_BTN}
              onClick={() => fileInputRef.current?.click()}
              disabled={isReadOnly}
              title={t("voice.attachImage")}
            >
              <Paperclip className="size-3.5" />
            </Button>

            {/* Voice dictation button */}
            {speech.isAvailable ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={speech.toggle}
                    disabled={isReadOnly || speech.isModelLoading || speech.isTranscribing}
                    className={`rounded-lg font-normal transition-colors duration-150 ${
                      speech.isListening
                        ? "text-red-400 bg-red-500/10 recording-pulse hover:bg-red-500/15"
                        : speech.isTranscribing
                          ? "text-amber-400"
                          : speech.isModelLoading
                            ? "text-muted-foreground/40 cursor-wait"
                            : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
                    }`}
                  >
                    {speech.isListening ? (
                      <MicOff className="size-3.5" />
                    ) : speech.isModelLoading || speech.isTranscribing ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : (
                      <Mic className="size-3.5" />
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">
                  {speech.error
                    ? speech.error
                    : speech.isModelLoading
                      ? t("voice.loadingSpeechModel", { percent: speech.loadProgress.toFixed(0) })
                      : speech.isTranscribing
                        ? t("voice.transcribing")
                        : speech.isListening
                          ? t("voice.stopDictation")
                          : t("voice.dictation")}
                </TooltipContent>
              </Tooltip>
            ) : speech.nativeHint ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="xs"
                    className="rounded-lg font-normal text-muted-foreground/40 cursor-default hover:bg-transparent"
                  >
                    <Mic className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">{speech.nativeHint}</TooltipContent>
              </Tooltip>
            ) : null}

            <span
              className="mx-0.5 h-3.5 w-px shrink-0 bg-border/20"
              aria-hidden="true"
            />

            {/* Engine picker */}
            <EnginePickerDropdown
              isProcessing={isProcessing}
              selectedAgent={selectedAgent ?? null}
              agents={agents ?? []}
              onAgentChange={onAgentChange ?? (() => {})}
              lockedEngine={lockedEngine}
              lockedAgentId={lockedAgentId}
              onManageACPs={onManageACPs}
            />

            {isReadOnly && onClear && (
              <Button
                variant="ghost"
                size="xs"
                className={`${TOOLBAR_BTN} shrink-0 text-amber-600 dark:text-amber-300`}
                onClick={() => void onClear()}
                disabled={isProcessing}
                title={t("engine.createPiChat")}
              >
                <Plus className="size-3.5" />
                {t("engine.createPiChat")}
              </Button>
            )}
          </div>

          {/* Right controls -- unified send/stop button */}
          <div className="flex shrink-0 items-center gap-2">
            <div className="relative">
              <Button
                size="icon"
                onClick={isProcessing ? onStop : handleSend}
                disabled={!isProcessing && sendDisabled}
                aria-label={isProcessing ? t("action.stop", { ns: "common" }) : t("action.send", { ns: "common" })}
                className="h-8 w-8 rounded-full shadow-sm transition-all duration-150 hover:shadow-md active:scale-95 disabled:shadow-none disabled:active:scale-100"
              >
                {isProcessing ? (
                  <Square className="h-3 w-3" />
                ) : (
                  <ArrowUp className="h-4 w-4" />
                )}
              </Button>
              {queuedCount > 0 && (
                <span className="absolute -end-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-medium text-primary-foreground">
                  {queuedCount}
                </span>
              )}
            </div>
          </div>
        </div>
        </div>
      </div>

      {/* Sunken meta row -- model + thinking, permission, context usage */}
      <div data-slot="composer-meta-row" className="pointer-events-auto mt-1.5 flex items-center gap-1 px-1 text-xs text-muted-foreground/80">
        {isRuntimeACP ? (
          <ModelThinkingDropdown
            isPccRemote={isPccRemoteAgentId(lockedAgentId ?? selectedAgent?.id)}
            open={nativeCommandMenu === "model"}
            onOpenChange={(open) => {
              setNativeCommandMenu((current) => (
                open ? "model" : current === "model" ? null : current
              ));
            }}
            isProcessing={isProcessing}
            acpConfigOptions={acpConfigOptions}
            acpConfigOptionsLoading={acpConfigOptionsLoading}
            acpConfigOptionsDormant={acpConfigOptionsDormant}
            onACPConfigChange={onACPConfigChange}
          />
        ) : (
          <span className="px-1 text-[11px] text-amber-700 dark:text-amber-300">
            {t(effectiveReadOnlyReason === "invalid"
              ? "engine.invalidReadOnly"
              : "engine.legacyReadOnly")}
          </span>
        )}
        {isRuntimeACP ? (
          onAcpPermissionBehaviorChange && (
            <AcpBehaviorDropdown
              acpPermissionBehavior={acpPermissionBehavior}
              onAcpPermissionBehaviorChange={onAcpPermissionBehaviorChange}
              disabled={isProcessing}
            />
          )
        ) : null}
        {(hasPiContextInspector || latestPiContextSnapshot || (contextUsage && contextUsage.contextWindow > 0)) && (
          <ContextGauge
            contextUsage={contextUsage}
            contextSnapshot={latestPiContextSnapshot}
            isCompacting={isCompacting ?? false}
            isProcessing={isProcessing}
            onCompact={onCompact}
            showWhenEmpty={hasPiContextInspector}
            onOpenInspector={hasPiContextInspector || contextInspectorSnapshots.length > 0
              ? onOpenContextInspector
              : undefined}
            className="ms-auto"
          />
        )}
      </div>

      {/* Deep folder confirmation dialog */}
      <ConfirmDialog
        open={showDeepFolderConfirm}
        onOpenChange={setShowDeepFolderConfirm}
        onConfirm={handleDeepFolderConfirm}
        title={t("deepFolder.title")}
        confirmLabel={t("deepFolder.sendAnyway")}
        cancelLabel={t("action.cancel", { ns: "common" })}
        confirmVariant="default"
        description={
          deepFolderInfo && (
            <div className="space-y-2 text-sm">
              <p>
                {t("deepFolder.introBefore")}
                <strong>{t("deepFolder.filesCount", { count: deepFolderInfo.fileCount })}</strong>
                {t("deepFolder.introTotaling")}
                <strong>
                  {t("deepFolder.sizeKb", { size: Math.round(deepFolderInfo.totalSize / 1024) })}
                </strong>
                {t("deepFolder.introTokens")}
                <strong>
                  {t("deepFolder.tokensCount", { tokens: deepFolderInfo.estimatedTokens.toLocaleString() })}
                </strong>
                {t("deepFolder.introAfter")}
              </p>
              <p className="text-muted-foreground">
                {t("deepFolder.impact")}
              </p>
              {deepFolderInfo.warnings.length > 0 && (
                <div className="mt-2 text-xs text-muted-foreground">
                  <p className="font-medium">
                    {t("deepFolder.skipNote")}
                  </p>
                  <ul className="ms-4 list-disc">
                    {deepFolderInfo.warnings.slice(0, 3).map((warning, i) => (
                      <li key={i}>{warning}</li>
                    ))}
                    {deepFolderInfo.warnings.length > 3 && (
                      <li>
                        {t("deepFolder.andMore", { count: deepFolderInfo.warnings.length - 3 })}
                      </li>
                    )}
                  </ul>
                </div>
              )}
            </div>
          )
        }
      />
    </div>
  );
});
