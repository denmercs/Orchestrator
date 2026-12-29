import { Text, View } from "react-native";
import { stepBar } from "../../shared/story-steps";
import type { EpicStory } from "../../shared/orchestration";
import { levelTone, SEGMENT_STYLES, type NodeContext, type Theme } from "../epic-board-model";
import type { Styles } from "./styles";

// A story's five-segment step bar (Plan or Diagnose, Implement, Review, PR, CI watch).
export function StepBarView({ story, stories, theme, styles }: { story: EpicStory; stories: EpicStory[]; theme: Theme; styles: Styles }) {
  const bar = stepBar(story, story.track, stories);
  return (
    <View style={styles.barRow} accessibilityLabel={`Phases: ${bar.labels.join(" · ")}`}>
      <Text style={styles.barGlyph}>▸</Text>
      <View style={styles.segments}>
        {bar.segments.map((seg, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a bar is a fixed ordered row of phase segments with no id, rebuilt whole when the phases change
          <View key={i} style={[styles.segment4, SEGMENT_STYLES[seg](theme)]} />
        ))}
      </View>
      <View style={styles.barEnd} />
    </View>
  );
}

// A running story's context: how full, coloured by level, with a red tick where it should act.
export function ContextBarView({ context, theme, styles }: { context: NodeContext; theme: Theme; styles: Styles }) {
  const tone = levelTone(context.level, theme);
  return (
    <View style={styles.barRow} accessibilityLabel={`Context used ${context.label}`}>
      <Text style={[styles.barGlyph, { color: tone, fontWeight: "600" }]}>$</Text>
      <View style={styles.ctxTrack}>
        <View style={[styles.ctxFill, { width: `${context.pct}%`, backgroundColor: tone }]} />
        <View style={[styles.ctxAct, { left: `${context.act}%`, backgroundColor: theme.colors.statusDanger }]} />
      </View>
      <Text style={[styles.barEnd, styles.ctxLabel, { color: tone }]}>{context.label}</Text>
    </View>
  );
}
