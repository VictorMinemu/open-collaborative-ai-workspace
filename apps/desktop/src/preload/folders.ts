import {
  FolderApplication,
  FolderChoose,
  FolderComparisonFileOutcome,
  FolderComparisonOutcome,
  FolderComparisonProof,
  FolderComparisonRequest,
  FolderComparisonTarget,
  FolderCopyOutcome,
  FolderDevice,
  FolderExportOutcome,
  FolderExportProof,
  FolderExportSelection,
  FolderInterruptOutcome,
  FolderManage,
  FolderOutcome,
  FolderPreviewOutcome,
  FolderRecoveryOutcome,
  FolderRecoveryQuery,
  FolderRecoveryRequest,
  FolderSelection,
} from "@ocw/contracts/folder-native";
import { Channels } from "../shared/channels";

type Invoke = (channel: string, ...args: unknown[]) => Promise<unknown>;
const refused = { kind: "refused", code: "unavailable" } as const;
export function folderBridge(isTop: boolean, argv: readonly string[], invoke: Invoke) {
  if (!isTop || !argv.includes("--ocw-main-window")) return {};
  const consent = async (channel: string, input: FolderChoose | FolderManage): Promise<FolderOutcome> => {
    try {
      return FolderOutcome.parse(await invoke(channel, input));
    } catch {
      return refused;
    }
  };
  return {
    applyFolderSelection: async (input: FolderSelection) => {
      try {
        return FolderApplication.parse(
          await invoke(Channels.applyFolderSelection, FolderSelection.parse(input)),
        );
      } catch {
        return refused;
      }
    },
    stopFolderSelection: async (input: FolderComparisonProof) => {
      try {
        return FolderInterruptOutcome.parse(
          await invoke(Channels.stopFolderSelection, FolderComparisonProof.parse(input)),
        );
      } catch {
        return refused;
      }
    },
    listFolderRecovery: async (input: FolderRecoveryQuery) => {
      try {
        return FolderRecoveryOutcome.parse(
          await invoke(Channels.listFolderRecovery, FolderRecoveryQuery.parse(input)),
        );
      } catch {
        return refused;
      }
    },
    saveFolderRecovery: async (input: FolderRecoveryRequest) => {
      try {
        return FolderCopyOutcome.parse(
          await invoke(Channels.saveFolderRecovery, FolderRecoveryRequest.parse(input)),
        );
      } catch {
        return refused;
      }
    },
    compareFolderResult: async (input: FolderComparisonTarget) => {
      try {
        return FolderComparisonOutcome.parse(
          await invoke(Channels.compareFolderResult, FolderComparisonTarget.parse(input)),
        );
      } catch {
        return refused;
      }
    },
    compareFolderFile: async (input: FolderComparisonRequest) => {
      try {
        return FolderComparisonFileOutcome.parse(
          await invoke(Channels.compareFolderFile, FolderComparisonRequest.parse(input)),
        );
      } catch {
        return refused;
      }
    },
    previewFolderExport: async (input: FolderExportSelection) => {
      try {
        return FolderPreviewOutcome.parse(
          await invoke(Channels.previewFolderExport, FolderExportSelection.parse(input)),
        );
      } catch {
        return refused;
      }
    },
    confirmFolderExport: async (input: FolderExportProof) => {
      try {
        return FolderExportOutcome.parse(
          await invoke(Channels.confirmFolderExport, FolderExportProof.parse(input)),
        );
      } catch {
        return refused;
      }
    },
    localFolderDevice: async () => {
      try {
        return FolderDevice.parse(await invoke(Channels.localFolderDevice));
      } catch {
        return null;
      }
    },
    chooseLocalFolder: async (input: FolderChoose) => {
      const args = FolderChoose.safeParse(input);
      return args.success ? consent(Channels.chooseLocalFolder, args.data) : refused;
    },
    manageLocalFolder: async (input: FolderManage) => {
      const args = FolderManage.safeParse(input);
      return args.success ? consent(Channels.manageLocalFolder, args.data) : refused;
    },
  };
}
