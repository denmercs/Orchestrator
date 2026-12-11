import { Pressable, Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { FlatList, Icon, Modal } from "@getpaseo/plugin/client/react-native";
import { browserPathText, folderRows } from "../standup-model";
import type { StandupStyles } from "./styles";
import type { Standup } from "./use-standup";

export function FolderModal({
  theme,
  styles,
  standup,
}: {
  theme: PluginSurfaceProps["theme"];
  styles: StandupStyles;
  standup: Standup;
}) {
  const { browseOpen, setBrowseOpen, listing, browseError, busy, loadFolder, saveFolderAndUpdate } = standup;
  return (
    <Modal
      title="Select standup folder"
      icon={<Icon name="FolderOpen" size={18} color={theme.colors.foreground} />}
      open={browseOpen}
      onOpenChange={setBrowseOpen}
    >
      <Modal.Content
        scrollable={false}
        style={{ backgroundColor: theme.colors.surface1 }}
        contentContainerStyle={{ padding: 0, gap: 0 }}
      >
        <View style={styles.browser}>
          <Text style={styles.browserPath} numberOfLines={2}>
            {browserPathText(listing)}
          </Text>
          {browseError ? <Text style={styles.danger}>{browseError}</Text> : null}
          <View style={styles.browserActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Go to parent folder"
              disabled={!listing?.parent || busy}
              onPress={() => {
                if (listing?.parent) {
                  void loadFolder(listing.parent);
                }
              }}
              style={styles.secondaryButton}
            >
              <Text style={styles.secondaryButtonText}>Up</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Use this folder for standup notes"
              disabled={!listing || busy}
              onPress={() => {
                if (listing) {
                  void saveFolderAndUpdate(listing.path);
                }
              }}
              style={styles.primaryButton}
            >
              <Text style={styles.primaryButtonText}>
                {busy ? "Working…" : "Use this folder"}
              </Text>
            </Pressable>
          </View>
          <FlatList
            style={styles.folderList}
            data={folderRows(listing)}
            keyExtractor={(item) => item.path}
            renderItem={({ item }) => (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Open folder ${item.name}`}
                onPress={() => {
                  void loadFolder(item.path);
                }}
                style={styles.folderRow}
              >
                <Text style={styles.folderName}>{item.name}</Text>
              </Pressable>
            )}
            ListEmptyComponent={
              <Text style={styles.hint}>{busy ? "Loading folders…" : "No subfolders."}</Text>
            }
          />
        </View>
      </Modal.Content>
    </Modal>
  );
}
