import { useMemo, useRef, useState, type ReactNode } from "react";
import { PanResponder, Pressable, Text, View } from "react-native";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import type { JiraPullRequest } from "../../shared/orchestration";
import type { BoardItem } from "../board-model";
import { cardStatus, moveTargets, prStatusLabel, repoShortName } from "../orchestration-dashboard-model";
import type { DashboardStyles } from "./styles";

export function JiraCard({
  item,
  column,
  columns,
  prs,
  prColors,
  styles,
  starting,
  onOpen,
  onOpenJira,
  onStart,
  onMove,
}: {
  item: BoardItem;
  column: string;
  columns: string[];
  prs: JiraPullRequest[];
  prColors: { foreground: string; muted: string };
  styles: DashboardStyles;
  starting: boolean;
  onOpen: (item: BoardItem) => void;
  onOpenJira: (item: BoardItem) => void;
  onStart: (item: BoardItem) => void;
  onMove: (column: string) => void;
}) {
  const [moving, setMoving] = useState(false);
  // The column already names the status; only call it out when they differ.
  const status = cardStatus(item.phaseLabel, column);
  return (
    <View style={styles.jiraCard}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${item.key} ${item.title}`}
        onPress={() => onOpen(item)}
        style={styles.cardBody}
      >
        <View style={styles.jiraCardHead}>
          <Text style={styles.cardKey}>{item.key}</Text>
          {status ? <Text style={styles.phaseChip}>{status}</Text> : null}
        </View>
        <Text style={styles.cardTitle} numberOfLines={2}>
          {item.title}
        </Text>
        {item.underTitle ? (
          <Text style={styles.cardMeta} numberOfLines={1}>
            Under {item.underTitle}
          </Text>
        ) : null}
        <Text style={styles.cardMeta} numberOfLines={1}>
          {item.detail}
        </Text>
      </Pressable>
      {prs.map((pr) => (
        <Pressable
          key={pr.url}
          accessibilityRole="link"
          accessibilityLabel={`Pull request ${pr.number}, ${pr.status.toLowerCase()}, ${pr.title}`}
          onPress={() => void openExternalUrl(pr.url)}
          style={styles.prRow}
        >
          <View style={styles.prRowLine}>
            <Icon name="Github" size={14} color={prColors.foreground} />
            <Text style={styles.prRowHead}>#{pr.number}</Text>
            <Text style={pr.status === "DRAFT" ? styles.prDraft : styles.prOpen}>
              {prStatusLabel(pr)}
            </Text>
            {pr.repo ? (
              <Text style={styles.prRepo} numberOfLines={1}>
                {repoShortName(pr.repo)}
              </Text>
            ) : null}
          </View>
          {pr.branch ? (
            <View style={styles.prRowLine}>
              <Icon name="GitBranch" size={12} color={prColors.muted} />
              <Text style={styles.prBranch} numberOfLines={1}>
                {pr.branch}
              </Text>
            </View>
          ) : null}
        </Pressable>
      ))}
      <View style={styles.blockedActions}>
        {item.retryLabel ? (
          <Pill label={item.retryLabel} styles={styles} onPress={() => onOpen(item)} />
        ) : null}
        {item.retryLabel && item.url ? (
          <Pill label="Open in Jira" styles={styles} onPress={() => onOpenJira(item)} />
        ) : null}
        {item.startLabel ? (
          <Pill
            label={starting ? "Starting…" : item.startLabel}
            styles={styles}
            onPress={() => onStart(item)}
          />
        ) : null}
        {/* The non-drag way to change status (keyboard, touch, compact and epic views). */}
        <Pill label={moving ? "Cancel" : "Move"} styles={styles} onPress={() => setMoving((open) => !open)} />
      </View>
      {moving ? (
        <View style={styles.blockedActions}>
          {moveTargets(columns, column)
            .map((name) => (
              <Pill
                key={name}
                label={`→ ${name}`}
                styles={styles}
                onPress={() => {
                  setMoving(false);
                  onMove(name);
                }}
              />
            ))}
        </View>
      ) : null}
    </View>
  );
}


// A card you can pick up. It only claims the gesture after a few pixels of movement, so taps
// still reach the buttons inside.
export function Draggable({
  style,
  onStart,
  onMove,
  onEnd,
  children,
}: {
  style: object | null;
  onStart: () => void;
  onMove: (dx: number, dy: number, x: number, y: number) => void;
  onEnd: (x: number | null, y: number | null) => void;
  children: ReactNode;
}) {
  const handlers = useRef({ onStart, onMove, onEnd });
  handlers.current = { onStart, onMove, onEnd };
  const responder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponderCapture: (_event, gesture) =>
          Math.abs(gesture.dx) + Math.abs(gesture.dy) > 6,
        onPanResponderGrant: () => handlers.current.onStart(),
        onPanResponderMove: (_event, gesture) =>
          handlers.current.onMove(gesture.dx, gesture.dy, gesture.moveX, gesture.moveY),
        onPanResponderRelease: (_event, gesture) => handlers.current.onEnd(gesture.moveX, gesture.moveY),
        onPanResponderTerminate: () => handlers.current.onEnd(null, null),
        onPanResponderTerminationRequest: () => false,
      }),
    [],
  );
  return (
    <View {...responder.panHandlers} style={style}>
      {children}
    </View>
  );
}


export function Pill({
  label,
  styles,
  onPress,
}: {
  label: string;
  styles: DashboardStyles;
  onPress: () => void;
}) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={styles.pill}>
      <Text style={styles.pillText}>{label}</Text>
    </Pressable>
  );
}
