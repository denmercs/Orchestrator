import { Pressable, Text, View } from "react-native";
import { Icon, Modal } from "@getpaseo/plugin/client/react-native";
import type { Theme } from "../epic-board-model";
import type { Styles } from "./styles";

export type MenuEntry = { label: string; icon: string; danger?: boolean; onPress(): void } | "separator";

// The ⋯ menu: Paseo's modal, which is a sheet on a phone. Picking an item closes it first.
export function ActionMenu({
  title,
  open,
  onOpenChange,
  items,
  theme,
  styles,
}: {
  title: string;
  open: boolean;
  onOpenChange(open: boolean): void;
  items: MenuEntry[];
  theme: Theme;
  styles: Styles;
}) {
  return (
    <Modal title={title} open={open} onOpenChange={onOpenChange}>
      <Modal.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
        {items.map((item, index) =>
          item === "separator" ? (
            // biome-ignore lint/suspicious/noArrayIndexKey: a separator has no identity and the menu is rebuilt whole on each open, so its position is its key
            <View key={`sep${index}`} style={styles.menuSeparator} />
          ) : (
            <Pressable
              key={item.label}
              accessibilityRole="menuitem"
              onPress={() => {
                onOpenChange(false);
                item.onPress();
              }}
              style={styles.menuItem}
            >
              <Icon name={item.icon} size={16} color={item.danger ? theme.colors.statusDanger : theme.colors.foreground} />
              <Text style={[styles.menuText, item.danger ? styles.buttonDangerText : null]}>{item.label}</Text>
            </Pressable>
          ),
        )}
      </Modal.Content>
    </Modal>
  );
}

export function IconButton({
  icon,
  label,
  theme,
  styles,
  onPress,
}: {
  icon: string;
  label: string;
  theme: Theme;
  styles: Styles;
  onPress(): void;
}) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={styles.iconButton}>
      <Icon name={icon} size={18} color={theme.colors.foreground} />
    </Pressable>
  );
}

export function Segmented<Value extends string>({
  value,
  options,
  styles,
  onChange,
}: {
  value: Value;
  options: [Value, string][];
  styles: Styles;
  onChange(value: Value): void;
}) {
  return (
    <View style={styles.segmented} accessibilityRole="tablist">
      {options.map(([id, label]) => (
        <Pressable
          key={id}
          accessibilityRole="tab"
          accessibilityState={{ selected: value === id }}
          onPress={() => onChange(id)}
          style={[styles.segment, value === id ? styles.segmentOn : null]}
        >
          <Text style={[styles.segmentText, value === id ? styles.segmentTextOn : null]}>{label}</Text>
        </Pressable>
      ))}
    </View>
  );
}

export function Button({
  label,
  primary,
  danger,
  disabled,
  styles,
  onPress,
}: {
  label: string;
  primary?: boolean;
  danger?: boolean;
  disabled?: boolean;
  styles: Styles;
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={[styles.button, primary ? styles.buttonPrimary : null, danger ? styles.buttonDanger : null, disabled ? styles.buttonDisabled : null]}
    >
      <Text style={[styles.buttonText, primary ? styles.buttonPrimaryText : null, danger ? styles.buttonDangerText : null]}>
        {label}
      </Text>
    </Pressable>
  );
}
