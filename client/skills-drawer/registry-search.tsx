import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/react-native";
import { searchSkillRegistry, type RegistryHit, type SkillSource } from "../../shared/pipeline";
import { installsLabel, rowState } from "../registry-search-model";
import { Chip } from "./controls";
import type { Styles } from "./styles";
import type { Connector } from "./use-connect-source";

const SEARCH_DEBOUNCE_MS = 300;

// skills.sh search. Connect adds the hit's repo as an imported source; whether a row shows as
// connected comes from the server, so the search re-runs when the sources change.
export function RegistrySearch({
  connector,
  sources,
  styles,
}: {
  connector: Connector;
  sources: SkillSource[];
  styles: Styles;
}) {
  const search = useRpc(searchSkillRegistry);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<RegistryHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sourcesKey = JSON.stringify(sources);
  // Any connect in progress, from either card, holds every row back.
  const connecting = connector.connecting ? connector.connecting.location : null;
  const connectError = connector.error?.from === "search" ? connector.error.message : null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: `sourcesKey` is the trigger: connecting, toggling or updating a source reruns the search, though the body never reads it
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setHits([]);
      setError(null);
      setSearching(false);
      return;
    }
    let stale = false;
    const timer = setTimeout(() => {
      setSearching(true);
      search({ query: trimmed })
        .then((result) => {
          if (!stale) {
            setHits(result.results);
            setError(result.error);
          }
        })
        .catch((cause: unknown) => {
          if (!stale) {
            setError(cause instanceof Error ? cause.message : "Could not search skills.sh.");
          }
        })
        .finally(() => {
          if (!stale) {
            setSearching(false);
          }
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [query, search, sourcesKey]);

  return (
    <View style={styles.cardBody}>
      <Text style={styles.muted}>Find a skill, then connect the repo that holds it. Nothing is installed.</Text>
      <TextInput
        accessibilityLabel="Search skills.sh"
        placeholder="Search skills.sh"
        value={query}
        onChangeText={setQuery}
        autoCapitalize="none"
        autoCorrect={false}
        style={styles.input}
      />
      {searching ? <Text style={styles.muted}>Searching…</Text> : null}
      {error ? <Text style={[styles.muted, styles.danger]}>{error}</Text> : null}
      {connectError ? <Text style={[styles.muted, styles.danger]}>{connectError}</Text> : null}
      {hits.map((hit) => {
        const row = rowState(hit, connecting);
        return (
          <View key={`${hit.source}/${hit.skillId}`} style={styles.rowWrap}>
            <View style={styles.flex1}>
              <Text style={styles.body}>{hit.name}</Text>
              <Text style={styles.muted}>
                {hit.source} · {installsLabel(hit.installs)}
              </Text>
            </View>
            <Chip
              label={row.label}
              active={hit.connected}
              styles={styles}
              onPress={row.canConnect ? () => void connector.connect(hit.source, "imported", "search") : undefined}
            />
          </View>
        );
      })}
    </View>
  );
}
