import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/react-native";
import type { JiraBoardOption } from "../../shared/orchestration";
import { boardPickerLabel, developerLabel } from "../orchestration-dashboard-model";
import type { DashboardStyles } from "./styles";

export function DeveloperPicker({
  options,
  selected,
  styles,
  onSelect,
}: {
  options: ReadonlyArray<readonly [string, number]>;
  selected: string;
  styles: DashboardStyles;
  onSelect: (name: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const label = developerLabel(selected);
  return (
    <View style={styles.popoverAnchor}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`Developer, ${label}. ${open ? "Collapse" : "Expand"} developer list`}
        onPress={() => setOpen((current) => !current)}
        style={[styles.picker, styles.pickerButton]}
      >
        <Text style={styles.pickerButtonText} numberOfLines={1}>
          {label}
        </Text>
        <Text style={styles.pickerChevron}>{open ? "▴" : "▾"}</Text>
      </Pressable>
      {open ? (
        // Floats over the board instead of pushing it down.
        <ScrollView style={styles.popover} nestedScrollEnabled>
          {options.map(([name, count]) => {
            const isSelected = name === selected;
            return (
              <Pressable
                key={name}
                accessibilityRole="button"
                accessibilityState={{ selected: isSelected }}
                accessibilityLabel={`${developerLabel(name)}, ${count} issues`}
                onPress={() => {
                  onSelect(name);
                  setOpen(false);
                }}
                style={[styles.pickerOption, isSelected ? styles.pickerOptionSelected : null]}
              >
                <Text
                  style={[
                    styles.pickerOptionText,
                    isSelected ? styles.pickerOptionTextSelected : null,
                  ]}
                >
                  {developerLabel(name)}
                </Text>
                <Text style={styles.pickerOptionMeta}>{count}</Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}
    </View>
  );
}

export function BoardPicker({
  boards,
  selectedId,
  open,
  filter,
  theme,
  styles,
  onFilterChange,
  onOpenChange,
  onSelect,
}: {
  boards: JiraBoardOption[];
  selectedId: string;
  open: boolean;
  filter: string;
  theme: PluginSurfaceProps["theme"];
  styles: DashboardStyles;
  onFilterChange: (filter: string) => void;
  onOpenChange: (open: boolean) => void;
  onSelect: (boardId: string) => void;
}) {
  const [filterDraft, setFilterDraft] = useState(filter);
  const committedFilter = useRef(filter);
  useEffect(() => {
    committedFilter.current = filter;
    setFilterDraft(filter);
  }, [filter]);
  // Submit and blur both fire on Enter; only commit a value once.
  const commitFilter = () => {
    const next = filterDraft.trim();
    if (next === committedFilter.current) {
      return;
    }
    committedFilter.current = next;
    onFilterChange(next);
  };
  const label = boardPickerLabel(boards, selectedId);
  return (
    <View style={styles.picker}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`Jira board, ${label}. ${open ? "Collapse" : "Expand"} board list`}
        onPress={() => onOpenChange(!open)}
        style={styles.pickerButton}
      >
        <Text style={styles.pickerButtonText} numberOfLines={1}>
          {label}
        </Text>
        <Text style={styles.pickerChevron}>{open ? "▴" : "▾"}</Text>
      </Pressable>
      <Modal
        title="Jira boards"
        icon={<Icon name="LayoutGrid" size={18} color={theme.colors.foreground} />}
        open={open}
        onOpenChange={onOpenChange}
      >
        <Modal.Content
          scrollable={false}
          style={{ backgroundColor: theme.colors.surface1 }}
          contentContainerStyle={{ padding: 0, gap: 0 }}
        >
          <TextInput
            accessibilityLabel="Filter Jira boards by name"
            placeholder="Filter boards by name (empty shows all)"
            placeholderTextColor={theme.colors.foregroundMuted}
            value={filterDraft}
            onChangeText={setFilterDraft}
            onSubmitEditing={commitFilter}
            onBlur={commitFilter}
            autoCapitalize="none"
            autoCorrect={false}
            style={styles.pickerFilter}
          />
          <ScrollView style={styles.pickerMenu} nestedScrollEnabled>
            {boards.length === 0 ? (
              <Text style={styles.pickerEmpty}>
                No boards match this filter. Clear it and press Enter to list every board.
              </Text>
            ) : (
              boards.map((board, index) => {
                const selectedBoard = board.id === selectedId;
                return (
                  <Pressable
                    key={board.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected: selectedBoard }}
                    accessibilityLabel={`${board.name}${board.projectKey ? `, ${board.projectKey}` : ""}`}
                    onPress={() => onSelect(board.id)}
                    style={[
                      styles.pickerOption,
                      index === 0 ? styles.pickerOptionFirst : null,
                      selectedBoard ? styles.pickerOptionSelected : null,
                    ]}
                  >
                    <Text
                      style={[
                        styles.pickerOptionText,
                        selectedBoard ? styles.pickerOptionTextSelected : null,
                      ]}
                    >
                      {board.name}
                    </Text>
                    {board.projectKey ? (
                      <Text style={styles.pickerOptionMeta}>{board.projectKey}</Text>
                    ) : null}
                  </Pressable>
                );
              })
            )}
          </ScrollView>
        </Modal.Content>
      </Modal>
    </View>
  );
}
