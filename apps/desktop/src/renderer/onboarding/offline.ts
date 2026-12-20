// The installed login handles API retry inside its existing private session.
// A legacy fallback document may never turn a query parameter into a target.
document.getElementById("retry")?.addEventListener("click", () => {
  if (location.href === "ocw-app://workspace/login") location.reload();
  else window.close();
});
