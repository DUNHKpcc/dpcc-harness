import { memo } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ModelLabel } from "@/components/ModelIcon";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { ACPConfigOption } from "@/types";
import { flattenConfigOptions } from "@/lib/engine/acp-utils";
import {
  getPiThinkingDisplayLevel,
  getPiThinkingProfile,
  normalizeModelId,
  type PiThinkingLevel,
} from "@shared/lib/model-effort-capabilities";
import {
  ModelOptionList,
  selectedModelOptionLabel,
  toAcpModelOptionItems,
} from "./ModelOptionList";
import { TOOLBAR_BTN } from "./constants";

interface ThinkingOptionItem {
  value: string;
  label: string;
  description?: string;
}

interface ModelThinkingDropdownProps {
  isPccRemote: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  isProcessing: boolean;
  acpConfigOptions?: ACPConfigOption[];
  acpConfigOptionsLoading?: boolean;
  acpConfigOptionsDormant?: boolean;
  onACPConfigChange?: (configId: string, value: string) => void;
}

export type ModelOptionsDisplayState = "ready" | "loading" | "dormant" | "unavailable";

export function resolveModelOptionsDisplayState({
  hasOptions,
  loading,
  dormant,
}: {
  hasOptions: boolean;
  loading: boolean;
  dormant: boolean;
}): ModelOptionsDisplayState {
  if (hasOptions) return "ready";
  if (loading) return "loading";
  if (dormant) return "dormant";
  return "unavailable";
}

export function findAcpOption(
  options: ACPConfigOption[] | undefined,
  kind: "model" | "thinking" | "mode",
): ACPConfigOption | undefined {
  if (!options) return undefined;
  if (kind === "model") {
    return options.find((option) => option.id === "model" || option.category === "model");
  }
  if (kind === "mode") {
    return options.find((option) => option.id === "mode" || option.category === "mode");
  }
  // Prefer dedicated thinking / effort options even when a `mode` option appears earlier
  // in the array (e.g. PCC Remote / claude-agent-acp returns `[mode, model, effort, ...]`).
  return options.find(
    (option) =>
      option.id === "thought_level"
      || option.category === "thought_level"
      || option.id === "effort",
  ) ?? options.find(
    (option) => option.id === "mode" || option.category === "mode",
  );
}

function compactAcpValueLabel(option: ACPConfigOption, label: string): string {
  const prefix = `${option.name}:`;
  return label.toLowerCase().startsWith(prefix.toLowerCase())
    ? label.slice(prefix.length).trim()
    : label;
}

function acpCurrentLabel(option: ACPConfigOption | undefined): string {
  if (!option) return "";
  const current = flattenConfigOptions(option.options).find(
    (candidate) => candidate.value === option.currentValue,
  );
  return compactAcpValueLabel(option, current?.name ?? option.currentValue);
}

function managedDpccPiModelId(value: string | undefined): string | undefined {
  const model = value?.trim();
  return model?.startsWith("pcc-agent-dpcc-") ? normalizeModelId(model) : undefined;
}

function AcpOptionSubmenu({
  option,
  items,
  onSelect,
}: {
  option: ACPConfigOption;
  items: ThinkingOptionItem[];
  onSelect: (configId: string, value: string) => void;
}) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger className="shrink-0">
        <span className="shrink-0">{option.name}</span>
        <span className="min-w-0 flex-1 truncate text-end text-xs text-muted-foreground">
          {acpCurrentLabel(option)}
        </span>
      </DropdownMenuSubTrigger>
      <DropdownMenuPortal>
        <DropdownMenuSubContent
          className="w-52 max-w-(--radix-dropdown-menu-content-available-width) overflow-y-auto overscroll-contain"
          style={{ maxHeight: "min(16rem, var(--radix-dropdown-menu-content-available-height))" }}
        >
          <DropdownMenuRadioGroup
            aria-label={option.name}
            value={option.currentValue}
            onValueChange={(value) => onSelect(option.id, value)}
          >
            {items.map((item) => (
              <DropdownMenuRadioItem key={item.value} value={item.value}>
                <div className="min-w-0">
                  <div className="truncate" title={item.label}>{item.label}</div>
                  {item.description && (
                    <div className="text-xs text-muted-foreground">{item.description}</div>
                  )}
                </div>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuSubContent>
      </DropdownMenuPortal>
    </DropdownMenuSub>
  );
}

export const ModelThinkingDropdown = memo(function ModelThinkingDropdown({
  isPccRemote,
  open,
  onOpenChange,
  isProcessing,
  acpConfigOptions,
  acpConfigOptionsLoading,
  acpConfigOptionsDormant,
  onACPConfigChange,
}: ModelThinkingDropdownProps) {
  const { t } = useTranslation("input");
  const acpModelOption = findAcpOption(acpConfigOptions, "model");
  const rawModeOption = findAcpOption(acpConfigOptions, "mode");
  const rawThinkingOption = findAcpOption(acpConfigOptions, "thinking");
  const acpThinkingOption = isPccRemote && rawThinkingOption?.id === rawModeOption?.id
    ? undefined
    : rawThinkingOption;
  const acpModeOption = rawModeOption && rawModeOption.id !== acpThinkingOption?.id
    ? rawModeOption
    : undefined;
  const acpModeItems: ThinkingOptionItem[] = acpModeOption
    ? flattenConfigOptions(acpModeOption.options).map((option) => ({
        value: option.value,
        label: compactAcpValueLabel(acpModeOption, option.name),
        description: option.description ?? undefined,
      }))
    : [];
  const hasModeOptions = acpModeItems.length > 0 && !!acpModeOption && !!onACPConfigChange;
  const acpModelItems = acpModelOption
    ? toAcpModelOptionItems(acpModelOption.options)
    : [];
  const dpccPiModelId = managedDpccPiModelId(acpModelOption?.currentValue);
  const piThinkingProfile = dpccPiModelId
    ? getPiThinkingProfile(dpccPiModelId)
    : undefined;
  const acpThinkingItems = acpThinkingOption
    ? flattenConfigOptions(acpThinkingOption.options).filter((option) =>
        piThinkingProfile === undefined
          || piThinkingProfile?.levels.includes(option.value as PiThinkingLevel),
      )
    : [];
  const thinkingItems: ThinkingOptionItem[] = acpThinkingItems.map((option) => ({
    value: option.value,
    label: dpccPiModelId
      ? getPiThinkingDisplayLevel(dpccPiModelId, option.value)
      : acpThinkingOption
        ? compactAcpValueLabel(acpThinkingOption, option.name)
        : option.name,
    description: option.description ?? undefined,
  }));
  const selectedThinkingValue = acpThinkingOption?.currentValue ?? "";
  const activeModelLabel = selectedModelOptionLabel(
    acpModelItems,
    acpModelOption?.currentValue ?? "",
    acpCurrentLabel(acpModelOption),
  );
  const activeThinkingLabel = thinkingItems.find(
    (option) => option.value === selectedThinkingValue,
  )?.label ?? "";
  const canChangeThinking = !!acpThinkingOption && !!onACPConfigChange;
  const hasThinkingOptions = thinkingItems.length > 0 && canChangeThinking;
  const hasModelOptions = acpModelItems.length > 0 && !!acpModelOption && !!onACPConfigChange;
  const showThinkingPanel = hasModelOptions || hasThinkingOptions;
  const displayState = resolveModelOptionsDisplayState({
    hasOptions: hasModelOptions || (isPccRemote && (hasThinkingOptions || hasModeOptions)),
    loading: !!acpConfigOptionsLoading,
    dormant: !!acpConfigOptionsDormant,
  });
  const isLoading = displayState === "loading";

  const handleThinkingSelect = (value: string) => {
    if (acpThinkingOption && onACPConfigChange) {
      onACPConfigChange(acpThinkingOption.id, value);
    }
  };

  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button
          data-slot="model-thinking-trigger"
          variant="ghost"
          size="xs"
          className={`${TOOLBAR_BTN} min-w-0 max-w-[70%] shrink`}
          disabled={isProcessing}
        >
          {isLoading ? (
            <Loader2 className="h-3 w-3 animate-spin text-muted-foreground/50" />
          ) : (
            <>
              {activeModelLabel && (
                <ModelLabel
                  model={acpModelOption?.currentValue ?? activeModelLabel}
                  brand={isPccRemote ? "claude" : undefined}
                  label={activeModelLabel}
                  iconSize={13}
                  className="min-w-0"
                />
              )}
              {activeThinkingLabel && (
                <span className="shrink-0 text-muted-foreground/70">
                  · {activeThinkingLabel}
                </span>
              )}
            </>
          )}
          <ChevronDown className="size-3 shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        data-slot="model-thinking-menu"
        align="start"
        className="flex w-72 max-w-(--radix-dropdown-menu-content-available-width) flex-col"
        style={{
          maxHeight: "min(32rem, var(--radix-dropdown-menu-content-available-height))",
          overflow: "hidden",
        }}
      >
        {isLoading && (
          <DropdownMenuItem data-slot="model-options-loading" disabled className="text-xs text-muted-foreground">
            <Loader2 className="h-3 w-3 animate-spin" />
            {t("engine.loadingOptions")}
          </DropdownMenuItem>
        )}
        {displayState === "dormant" && (
          <DropdownMenuItem data-slot="model-options-dormant" disabled className="text-xs text-muted-foreground">
            {t("engine.optionsAfterFirstMessage")}
          </DropdownMenuItem>
        )}
        {!isLoading && hasModelOptions && (
          <DropdownMenuGroup className={isPccRemote
            ? "flex min-h-0 flex-1 flex-col overflow-hidden"
            : "flex min-h-24 flex-1 flex-col overflow-hidden"}
          >
            <DropdownMenuLabel className="shrink-0 text-[10px] font-medium text-muted-foreground">
              {t("engine.model")}
            </DropdownMenuLabel>
            <ModelOptionList
              items={acpModelItems}
              modelBrand={isPccRemote ? "claude" : undefined}
              selectedId={acpModelOption?.currentValue ?? ""}
              onSelect={acpModelOption && onACPConfigChange
                ? (value) => onACPConfigChange(acpModelOption.id, value)
                : () => {}}
              keepOpenOnSelect
              constrainHeight={false}
              className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain [scrollbar-gutter:stable]"
            />
          </DropdownMenuGroup>
        )}
        {!isLoading && hasModelOptions && (!isPccRemote || hasThinkingOptions || hasModeOptions) && (
          <DropdownMenuSeparator className="shrink-0" />
        )}
        {isPccRemote && !isLoading && acpThinkingOption && hasThinkingOptions && onACPConfigChange && (
          <AcpOptionSubmenu option={acpThinkingOption} items={thinkingItems} onSelect={onACPConfigChange} />
        )}
        {isPccRemote && !isLoading && acpModeOption && hasModeOptions && onACPConfigChange && (
          <AcpOptionSubmenu option={acpModeOption} items={acpModeItems} onSelect={onACPConfigChange} />
        )}
        {!isPccRemote && !isLoading && showThinkingPanel && (
          <DropdownMenuGroup data-slot="thinking-option-panel" className="shrink-0">
            <DropdownMenuLabel className="text-[10px] font-medium text-muted-foreground">
              {acpThinkingOption?.name
                ? acpThinkingOption.name
                : t("engine.thinking")}
            </DropdownMenuLabel>
            <div className="max-h-60 overflow-x-hidden overflow-y-auto overscroll-contain">
              {hasThinkingOptions ? thinkingItems.map((option) => (
                <DropdownMenuItem
                  key={option.value}
                  onClick={() => handleThinkingSelect(option.value)}
                  className={option.value === selectedThinkingValue ? "bg-accent" : ""}
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate capitalize" title={option.label}>
                      {option.label}
                    </div>
                    {option.description && (
                      <div className="line-clamp-2 text-[10px] text-muted-foreground">
                        {option.description}
                      </div>
                    )}
                  </div>
                </DropdownMenuItem>
              )) : (
                <DropdownMenuItem disabled className="text-xs text-muted-foreground">
                  {t("engine.noThinkingOptions")}
                </DropdownMenuItem>
              )}
            </div>
          </DropdownMenuGroup>
        )}
        {!isPccRemote && !isLoading && hasModeOptions && acpModeOption && (
          <>
            <DropdownMenuSeparator className="shrink-0" />
            <DropdownMenuGroup data-slot="mode-option-panel" className="shrink-0">
              <DropdownMenuLabel className="text-[10px] font-medium text-muted-foreground">
                {acpModeOption.name}
              </DropdownMenuLabel>
              <div className="max-h-40 overflow-x-hidden overflow-y-auto overscroll-contain">
                {acpModeItems.map((option) => (
                  <DropdownMenuItem
                    key={option.value}
                    onClick={() => onACPConfigChange?.(acpModeOption.id, option.value)}
                    className={option.value === acpModeOption.currentValue ? "bg-accent" : ""}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate" title={option.label}>
                        {option.label}
                      </div>
                      {option.description && (
                        <div className="line-clamp-2 text-[10px] text-muted-foreground">
                          {option.description}
                        </div>
                      )}
                    </div>
                  </DropdownMenuItem>
                ))}
              </div>
            </DropdownMenuGroup>
          </>
        )}
        {displayState === "unavailable" && (
          <DropdownMenuItem data-slot="model-options-unavailable" disabled className="text-xs text-muted-foreground">
            {t("engine.noOptions")}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
});
