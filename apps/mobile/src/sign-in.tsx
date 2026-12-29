import { useRef, useState } from "react";
import type { TextInputInstance } from "react-native";
import type { SignInRequest } from "../../../packages/contracts/src/identity";
import { Action, Copy, Entry, Page, Stack } from "./native-ui";
import { signInState, validateSignIn } from "./sign-in-state";

type Props = {
  origin: string;
  submit: (input: SignInRequest) => Promise<void>;
  reason?: "expired" | "offline" | "rejected";
};
export function SignInScreen({ origin, submit, reason }: Props) {
  const email = useRef<TextInputInstance>(null);
  const password = useRef<TextInputInstance>(null);
  const [form, setForm] = useState(() =>
    signInState(reason === "expired" ? "inactive" : (reason ?? "inactive")),
  );
  function send() {
    if (form.submitting) return;
    const checked = validateSignIn(form.email, form.password);
    if ("focus" in checked) {
      const address = checked.focus === "email";
      setForm({ ...form, error: address ? "Enter a valid email address." : "Enter your password." });
      (address ? email : password).current?.focus();
      return;
    }
    setForm({ ...signInState("inactive"), submitting: true });
    void submit(checked.input);
  }
  return (
    <Page title="Sign in to Tandem" testID="ocw.signed-out">
      <Copy kind="hint">Workspace</Copy>
      <Copy>{origin}</Copy>
      {reason === "expired" ? (
        <Copy testID="ocw.revoked" live>
          Sign in again to check your inbox.
        </Copy>
      ) : null}
      {form.error ? <Copy live>{form.error}</Copy> : null}
      <Stack>
        <Entry
          label="Email"
          testID="ocw.email"
          control={email}
          value={form.email}
          onChangeText={(value) => setForm({ ...form, email: value, error: null })}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          textContentType="none"
          importantForAutofill="no"
          keyboardType="email-address"
          returnKeyType="next"
          onSubmitEditing={() => password.current?.focus()}
          maxLength={320}
        />
        <Entry
          label="Password"
          testID="ocw.password"
          control={password}
          value={form.password}
          onChangeText={(value) => setForm({ ...form, password: value, error: null })}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          textContentType="none"
          importantForAutofill="no"
          secureTextEntry
          returnKeyType="go"
          onSubmitEditing={send}
        />
        <Action label="Sign in" kind="main" testID="ocw.sign-in" disabled={form.submitting} onPress={send} />
      </Stack>
      <Copy kind="hint">
        Your session stays on this phone until you sign out, the app closes or the session expires.
      </Copy>
    </Page>
  );
}
