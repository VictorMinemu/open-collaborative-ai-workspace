import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  AccessibilityInfo,
  BackHandler,
  KeyboardAvoidingView,
  PanResponder,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  type TextInputInstance,
  type TextInputProps,
  type TextInstance,
  useColorScheme,
  useWindowDimensions,
  View,
} from "react-native";
import type { Insets } from "./bridge";
import { native } from "./platform";
import { displayText } from "./presentation";

// The web tokens converted from OKLCH to sRGB for native system controls.
const dark = {
  bg: "#0c0c0e",
  ink: "#f5f5f6",
  surface: "#121215",
  muted: "#9797a0",
  line: "#404048",
  stroke: "#80808c",
  focus: "#9d9fff",
  accent: "#6162e2",
  danger: "#d02a3a",
};
const light = {
  bg: "#ffffff",
  ink: "#18181b",
  surface: "#fafafa",
  muted: "#686871",
  line: "#e4e4e7",
  stroke: "#83838d",
  focus: "#524ce3",
  accent: "#524ce3",
  danger: "#e7000b",
};
function usePalette() {
  return useColorScheme() === "dark" ? dark : light;
}

const styles = StyleSheet.create({
  frame: { flex: 1 },
  content: {
    flexGrow: 1,
    paddingHorizontal: 16,
    paddingVertical: 16,
    gap: 16,
    alignSelf: "center",
    width: "100%",
    maxWidth: 760,
  },
  stack: { gap: 8, minWidth: 0 },
  group: { borderWidth: 1, borderRadius: 16, padding: 16, gap: 12, minWidth: 0 },
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  target: {
    borderRadius: 12,
    borderWidth: 2,
    paddingHorizontal: 14,
    paddingVertical: 10,
    alignItems: "center",
    justifyContent: "center",
    minHeight: 48,
    minWidth: 48,
    maxWidth: "100%",
    flexShrink: 1,
  },
  button: { fontWeight: "600", fontSize: 16, textAlign: "center", flexShrink: 1 },
  input: {
    borderWidth: 2,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    minHeight: 48,
    fontSize: 17,
  },
  body: { fontSize: 16, flexShrink: 1 },
  hint: { fontSize: 15, flexShrink: 1 },
  title: { fontWeight: "700", fontSize: 28, flexShrink: 1 },
  label: { fontWeight: "600", fontSize: 18, flexShrink: 1 },
  code: { fontSize: 15, flexShrink: 1, fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace" },
});

export function Copy({
  children,
  kind = "body",
  live = false,
  testID,
}: {
  children: string;
  kind?: "body" | "hint" | "label" | "code";
  live?: boolean;
  testID?: string;
}) {
  const c = usePalette();
  return (
    <Text
      testID={testID}
      accessibilityLiveRegion={live ? "polite" : "none"}
      style={[styles[kind], { color: kind === "hint" ? c.muted : c.ink }]}
    >
      {displayText(children)}
    </Text>
  );
}
export function Heading({ children, testID }: { children: string; testID?: string }) {
  const c = usePalette();
  const ref = useRef<TextInstance>(null);
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      if (ref.current) AccessibilityInfo.sendAccessibilityEvent(ref.current, "focus");
    });
    return () => cancelAnimationFrame(id);
  }, []);
  return (
    <Text
      ref={ref}
      accessibilityRole="header"
      accessible
      testID={testID}
      style={[styles.title, { color: c.ink }]}
    >
      {displayText(children)}
    </Text>
  );
}
export function Stack({ children, row = false }: { children: ReactNode; row?: boolean }) {
  return <View style={row ? styles.row : styles.stack}>{children}</View>;
}
export function Group({ children }: { children: ReactNode }) {
  const c = usePalette();
  return <View style={[styles.group, { borderColor: c.line, backgroundColor: c.surface }]}>{children}</View>;
}
type ButtonProps = {
  label: string;
  onPress: () => void;
  testID?: string;
  selected?: boolean;
  disabled?: boolean;
  kind?: "main" | "danger" | "neutral";
  role?: "button" | "tab" | "radio";
};
export function Action({
  label,
  onPress,
  selected,
  disabled,
  testID,
  kind = "neutral",
  role = "button",
}: ButtonProps) {
  const c = usePalette();
  const [focus, setFocus] = useState(false);
  const fill = kind !== "neutral" || selected;
  const text = displayText(label);
  return (
    <Pressable
      accessibilityRole={role}
      accessibilityLabel={text}
      testID={testID}
      accessible
      accessibilityState={{
        disabled: !!disabled,
        ...(role === "radio" ? { checked: !!selected } : { selected }),
      }}
      disabled={disabled}
      focusable
      onFocus={() => setFocus(true)}
      onBlur={() => setFocus(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.target,
        {
          opacity: disabled ? 0.55 : pressed ? 0.8 : 1,
          backgroundColor: kind === "danger" ? c.danger : fill ? c.accent : c.bg,
          borderColor: focus ? (fill ? c.ink : c.focus) : fill ? "transparent" : c.stroke,
        },
      ]}
    >
      <Text style={[styles.button, { color: fill ? "#ffffff" : c.ink }]}>{text}</Text>
    </Pressable>
  );
}
type EntryProps = Omit<TextInputProps, "style" | "accessibilityLabel" | "onFocus" | "onBlur"> & {
  label: string;
  control?: React.Ref<TextInputInstance>;
};
export function Entry({ label, control, ...props }: EntryProps) {
  const c = usePalette();
  const [focus, setFocus] = useState(false);
  return (
    <Stack>
      <Copy kind="label">{label}</Copy>
      <TextInput
        {...props}
        ref={control}
        accessibilityLabel={label}
        onFocus={() => setFocus(true)}
        onBlur={() => setFocus(false)}
        style={[
          styles.input,
          { backgroundColor: c.bg, color: c.ink, borderColor: focus ? c.focus : c.stroke },
        ]}
      />
    </Stack>
  );
}

type PageProps = {
  title: string;
  testID: string;
  children: ReactNode;
  back?: () => void;
  onRefresh?: () => void;
};
export function Page({ title, testID, children, back, onRefresh }: PageProps) {
  const palette = usePalette();
  const { width, height } = useWindowDimensions();
  const [nativeInsets, setNativeInsets] = useState<Insets>({ top: 48, bottom: 36, left: 0, right: 0 });
  const backRef = useRef(back);
  useEffect(() => {
    backRef.current = back;
  }, [back]);
  useEffect(() => {
    let valid = true;
    const update = () =>
      native.insets().then((v) => {
        if (
          valid &&
          [v.top, v.bottom, v.left, v.right].every(
            (n) => Number.isFinite(n) && n >= 0 && n < Math.max(width, height),
          )
        )
          setNativeInsets(v);
      });
    let retry: ReturnType<typeof setTimeout> | undefined;
    void update().catch(() => {
      if (valid)
        retry = setTimeout(() => {
          void update().catch(() => {});
        }, 250);
    });
    return () => {
      valid = false;
      clearTimeout(retry);
    };
  }, [height, width]);
  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (!backRef.current) return false;
      backRef.current();
      return true;
    });
    return () => subscription.remove();
  }, []);
  const [edge] = useState(() =>
    PanResponder.create({
      onMoveShouldSetPanResponder: (_, g) =>
        Platform.OS === "ios" && !!backRef.current && g.x0 < 26 && g.dx > 16 && Math.abs(g.dy) < 12,
      onPanResponderRelease: (_, g) => {
        if (g.dx > 74 && Math.abs(g.dy) < 55) backRef.current?.();
      },
    }),
  );
  return (
    <View
      style={[
        styles.frame,
        {
          backgroundColor: palette.bg,
          paddingTop: nativeInsets.top,
          paddingBottom: nativeInsets.bottom,
          paddingLeft: nativeInsets.left,
          paddingRight: nativeInsets.right,
        },
      ]}
      {...edge.panHandlers}
    >
      <StatusBar barStyle={palette === dark ? "light-content" : "dark-content"} />
      <KeyboardAvoidingView style={styles.frame} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustContentInsets={false}
          refreshControl={
            onRefresh ? (
              <RefreshControl refreshing={false} onRefresh={onRefresh} tintColor={palette.focus} />
            ) : undefined
          }
        >
          {back ? <Action label="Back" onPress={back} testID="ocw.back" /> : null}
          <Heading testID={testID}>{title}</Heading>
          {children}
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}
