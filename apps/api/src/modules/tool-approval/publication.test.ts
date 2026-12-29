import { describe, expect, it } from "vitest";
import { neutralButton, overlaps, type Publication, samePublication, stepOf } from "./publication";

const chat: Publication = {
  text: "Abrimos a las 9\n#tienda",
  files: [{ id: "a", name: "a.jpg", size: 1 }],
  shownPlace: null,
};
const card = { ...chat, shownPlace: "a message to Ana" };
const click = (p: Publication, name: string, role = "button") =>
  stepOf(p, { action: "click", element: { role, name } });

describe("what an approved publication covers (ADR-0167)", () => {
  it("the steps that reach the composer, fill it in and send it, in the languages a site speaks", () => {
    for (const [step, names] of Object.entries({
      move: [
        "New post",
        "Create new post",
        "Start a post",
        "Select from computer",
        "Photo/video",
        "Next",
        "Nueva publicación",
        "Siguiente",
        "Not now",
        "Cerrar",
        "What's on your mind, Víctor?",
        "¿En qué estás pensando?",
      ],
      post: ["Post", "Publicar", "Publier", "Pubblica", "Veröffentlichen"],
      answer: [
        "Reply",
        "Reply to ana",
        "Responder a ana.perez",
        "Comment",
        "Post comment",
        "Añadir un comentario",
        "3 Replies. Reply",
      ],
      send: ["Share", "Share now", "Compartir", "Teilen"],
    }))
      for (const name of names) expect(click(chat, name), name).toBe(step);
    expect(click(chat, "Write a caption…", "textbox")).toBe("move");
    expect(click(chat, "New post", "link")).toBe("move");
  });

  it("never another act on the account, even one the page names like a step", () => {
    for (const name of [
      "Continue",
      "Continue as Victor",
      // Letters the lists cannot read are never left out in silence.
      "Post Удалить",
      "Next 削除",
      "Share и оплатить",
      "Роst",
      "Allow",
      "Add friend",
      "Add email",
      "Add phone number",
      "Add to cart",
      "Upload contacts",
      "Create group",
      "Create ad",
      "Share with Ana",
      "Save",
      "Submit",
      "Done",
      "OK",
      "Delete post",
      "Eliminar publicación",
      "Boost post",
      "Follow",
      "Like",
      "Block ana",
      "Share and pay",
      "New account",
      "Post settings",
      "Löschen",
      "",
      "✓",
      "3",
    ])
      expect(click(card, name), name).toBeNull();
    expect(stepOf(card, { action: "click", element: null })).toBeNull();
    expect(click(card, "Share", "checkbox")).toBeNull();
    expect(stepOf(card, { action: "select", element: { role: "combobox", name: "Audience" } })).toBeNull();
  });

  it("a private message only when the person saw who it goes to", () => {
    for (const [name, step] of [
      ["Send", "send"],
      ["Enviar", "send"],
      ["Send message", "send"],
      ["Message", "answer"],
    ] as const) {
      expect(click(chat, name), name).toBeNull();
      expect(click(card, name), name).toBe(step);
    }
    const press = (p: Publication, key: string, element: { role: string; name: string } | null) =>
      stepOf(p, { action: "press", key, element });
    const box = { role: "textbox", name: "Message" };
    expect(press(chat, "Enter", box)).toBeNull();
    expect(press(card, "Enter", box)).toBe("send");
    expect(press(card, "Enter", null)).toBeNull();
    expect(press(chat, "Escape", null)).toBe("move");
    for (const key of ["a", "Delete", "Backspace"]) expect(press(card, key, box), key).toBeNull();
  });

  it("the whole approved text in a text field, and its files", () => {
    const type = (text: string, role = "textbox") =>
      stepOf(chat, { action: "type", text, element: { role, name: "Caption" } });
    expect(type(chat.text)).toBe("type");
    for (const no of ["", "Abrimos a las 9", "Abrimos a las 10", `@ana ${chat.text}`, `${chat.text} x`])
      expect(type(no), no).toBeNull();
    const attach = (p: Publication, name = "Select from computer") =>
      stepOf(p, { action: "attach", element: { role: "button", name } });
    expect(attach(chat)).toBe("move");
    expect(attach(chat, "Share")).toBeNull();
    expect(attach({ ...chat, files: [] })).toBeNull();
  });

  it("is the same publication on another page of the site, and no other", () => {
    const args = { contextId: "1", host: "www.a.test", sessionSite: "a.test", value: "hi", place: "feed" };
    expect(samePublication({ args }, { ...args, contextId: "2", host: "b.a.test" })).toBe(true);
    for (const other of [{ value: "ho" }, { place: "ana" }, { sessionSite: "c.test" }, { files: [] }])
      expect(samePublication({ args }, { ...args, ...other })).toBe(false);
  });

  it("one message publishes a text, a part of it or a file once on each site", () => {
    const a = { host: "a.test", value: "One\nTwo", files: [{ id: "f" }], place: "x" };
    expect(overlaps(a, { ...a, place: "y" })).toBe(true);
    expect(overlaps(a, { host: "a.test", value: "two" })).toBe(true);
    expect(overlaps(a, { host: "a.test", value: "", files: [{ id: "f" }] })).toBe(true);
    expect(overlaps(a, { host: "a.test", value: "Three" })).toBe(false);
    expect(overlaps(a, { ...a, host: "b.test" })).toBe(false);
  });

  it("knows the buttons that only move around", () => {
    for (const n of [
      "Close",
      "Not now",
      "Ahora no",
      "Next",
      "View all 12 comments",
      "Ver más",
      "Load more comments",
    ])
      expect(neutralButton(n), n).toBe(true);
    for (const n of ["Close account", "Next: pay", "Share", "Accept", "Cancel subscription", ""])
      expect(neutralButton(n), n).toBe(false);
  });
});
