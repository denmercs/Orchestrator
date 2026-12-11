import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon, TextInput } from "@getpaseo/plugin/client/react-native";
import type { SkillSource } from "../../shared/pipeline";
import { ADD_MODES, SCOPE_LABEL, draftKind, repoHint, type AddMode } from "../pipeline-drawer-model";
import { Chip } from "./controls";
import { RegistrySearch } from "./registry-search";
import type { Styles } from "./styles";
import type { Connector } from "./use-connect-source";

type SourceKind = SkillSource["kind"];

// The "Add a source" card: a switch between connecting a repo or folder and searching skills.sh.
export function AddSource({
  connector,
  sources,
  styles,
}: {
  connector: Connector;
  sources: SkillSource[];
  styles: Styles;
}) {
  const [mode, setMode] = useState<AddMode>("repo");
  return (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>Add a source</Text>
      <View style={[styles.segmented, styles.selfStart]}>
        {ADD_MODES.map((m) => (
          <Pressable
            key={m.id}
            accessibilityRole="tab"
            accessibilityState={{ selected: mode === m.id }}
            onPress={() => setMode(m.id)}
            style={[styles.segment, mode === m.id ? styles.segmentActive : null]}
          >
            <Text style={mode === m.id ? styles.chipTextActive : styles.headerButtonText}>{m.label}</Text>
          </Pressable>
        ))}
      </View>
      {mode === "repo" ? (
        <ConnectSource connector={connector} styles={styles} />
      ) : (
        <RegistrySearch connector={connector} sources={sources} styles={styles} />
      )}
    </View>
  );
}

function ConnectSource({ connector, styles }: { connector: Connector; styles: Styles }) {
  const busy = connector.connecting !== null;
  const error = connector.error?.from === "field" ? connector.error.message : null;
  const [draft, setDraft] = useState("");
  const [kind, setKind] = useState<SourceKind>("personal");

  async function connect() {
    if (await connector.connect(draft.trim(), kind, "field")) {
      setDraft("");
    }
  }

  return (
    <View style={styles.cardBody}>
      <View style={styles.rowWrap}>
        <View style={[styles.inputWrap, styles.flex1]}>
          <Icon name={draftKind(draft) === "folder" ? "Folder" : "Github"} size={16} color={styles.iconMuted.color} />
          <TextInput
            accessibilityLabel="Skill repo to connect"
            placeholder="owner/repo, git URL, or /path/to/folder"
            value={draft}
            onChangeText={setDraft}
            onSubmitEditing={() => void connect()}
            autoCapitalize="none"
            autoCorrect={false}
            style={[styles.inputBare, styles.flex1]}
          />
        </View>
        <Chip
          label={connector.connecting?.from === "field" ? "Connecting…" : "Connect"}
          styles={styles}
          onPress={busy ? undefined : () => void connect()}
        />
      </View>
      <View style={styles.rowWrap}>
        <Text style={styles.muted}>Label as</Text>
        {(["team", "personal", "imported"] as const).map((k) => (
          <Chip key={k} label={SCOPE_LABEL[k]} active={kind === k} styles={styles} onPress={() => setKind(k)} />
        ))}
      </View>
      <Text style={styles.muted}>{repoHint(draft)}</Text>
      {error ? <Text style={[styles.muted, styles.danger]}>{error}</Text> : null}
    </View>
  );
}
