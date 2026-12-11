import { Pressable, Text, View } from "react-native";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { prKeyText, prRepoText, visiblePrs, type MergedPr } from "../standup-model";
import type { StandupStyles } from "./styles";

export function MergedList({
  label,
  prs,
  limit,
  error,
  empty,
  styles,
}: {
  label: string;
  prs: MergedPr[];
  limit?: number;
  error: string | null;
  empty: string;
  styles: StandupStyles;
}) {
  const visible = visiblePrs(prs, limit);
  return (
    <>
      <Text style={styles.label}>
        {label} · {prs.length}
      </Text>
      {error ? <Text style={styles.danger}>{error}</Text> : null}
      {prs.length === 0 && !error ? (
        <Text style={styles.hint}>{empty}</Text>
      ) : (
        visible.map((pr) => (
          <Pressable
            key={`${pr.repo}-${pr.number}`}
            accessibilityRole="button"
            accessibilityLabel={`Open pull request ${pr.number} ${pr.title}`}
            onPress={() => {
              void openExternalUrl(pr.url);
            }}
            style={styles.prRow}
          >
            <Text style={styles.prKey}>{prKeyText(pr)}</Text>
            <Text style={styles.prTitle} numberOfLines={2}>
              {pr.title}
            </Text>
            <Text style={styles.note} numberOfLines={1}>
              {prRepoText(pr)}
            </Text>
          </Pressable>
        ))
      )}
    </>
  );
}
