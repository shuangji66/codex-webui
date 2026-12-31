// 步骤种类 → 图标（卡片与过程组头共用一份映射）。
//
// 单独一个文件是为了让 `ProcessGroup` 与 `ItemCard` 都能取到它而不互相 import
// （两边都要画图标，图标若各写一份，组头与行内的图形就会漂移）。
import {
  IconArchive,
  IconClock,
  IconEye,
  IconFile,
  IconGit,
  IconHook,
  IconImage,
  IconPlug,
  IconSearch,
  IconSliders,
  IconSpark,
  IconSparkles,
  IconTerminal,
} from "../common/Icons";
import type { StepKind } from "../../lib/steps";

export function stepIcon(kind: StepKind, size = 13) {
  switch (kind) {
    case "command":
      return <IconTerminal size={size} />;
    case "edit":
      return <IconFile size={size} />;
    case "read":
      return <IconEye size={size} />;
    case "web":
      return <IconSearch size={size} />;
    case "plan":
      return <IconSliders size={size} />;
    case "review":
      return <IconGit size={size} />;
    case "context":
      return <IconArchive size={size} />;
    case "wait":
      return <IconClock size={size} />;
    case "hook":
      return <IconHook size={size} />;
    case "imageGen":
      return <IconImage size={size} />;
    case "subagents":
      return <IconSparkles size={size} />;
    case "thinking":
      return <IconSpark size={size} />;
    default:
      return <IconPlug size={size} />;
  }
}
