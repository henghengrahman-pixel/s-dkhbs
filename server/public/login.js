"use strict";

const form = document.getElementById("login");
const error = document.getElementById("loginError");
const submit = form.querySelector("button");

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  submit.disabled = true;
  error.textContent = "";
  try {
    const response = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-TOGE-Request": "1" },
      body: JSON.stringify({
        id: document.getElementById("id").value,
        password: document.getElementById("password").value,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error((await response.json()).error);
    location.reload();
  } catch (failure) {
    error.textContent = failure.message || "Server tidak dapat dihubungi.";
  } finally {
    submit.disabled = false;
  }
});
