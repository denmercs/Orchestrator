import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { stepClamp } from "../skills-drawer-model";
import type { Styles } from "./styles";

// `filled` makes the active chip solid (foreground fill, inverted text) instead of outlined.
export function Chip({
  label,
  active,
  filled,
  styles,
  onPress,
}: {
  label: string;
  active?: boolean;
  filled?: boolean;
  styles: Styles;
  onPress?(): void;
}) {
  const on = active ? (filled ? styles.chipFilled : styles.chipActive) : null;
  const onText = active ? (filled ? styles.chipTextFilled : styles.chipTextActive) : null;
  return (
    <Pressable
      accessibilityRole="button"
      disabled={!onPress}
      onPress={onPress}
      style={[styles.chip, on]}
    >
      <Text style={[styles.chipText, onText]}>{label}</Text>
    </Pressable>
  );
}

export function Stepper({
  label,
  value,
  styles,
  onChange,
}: {
  label: string;
  value: number;
  styles: Styles;
  onChange(value: number): void;
}) {
  return (
    <View style={styles.rowWrap}>
      <Chip label="−" styles={styles} onPress={() => onChange(stepClamp(value, -1))} />
      <Text style={styles.body}>
        {value} {label}
      </Text>
      <Chip label="+" styles={styles} onPress={() => onChange(stepClamp(value, 1))} />
    </View>
  );
}

export function ValueRow({ label, styles, children }: { label: string; styles: Styles; children: ReactNode }) {
  return (
    <View style={styles.gridRow}>
      <Text style={styles.label}>{label}</Text>
      <View style={styles.flex1}>{children}</View>
    </View>
  );
}

// − value + with an optional trailing unit and value colour; `onStep` gets +1 or −1.
export function ValueStepper({
  text,
  suffix,
  tone,
  styles,
  onStep,
}: {
  text: string;
  suffix?: string;
  tone?: Styles["danger"];
  styles: Styles;
  onStep(direction: 1 | -1): void;
}) {
  return (
    <View style={styles.rowWrap}>
      <Chip label="−" styles={styles} onPress={() => onStep(-1)} />
      <Text style={[styles.body, styles.stepValue, tone]}>{text}</Text>
      <Chip label="+" styles={styles} onPress={() => onStep(1)} />
      {suffix ? <Text style={styles.muted}>{suffix}</Text> : null}
    </View>
  );
}
