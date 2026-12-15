(() => {
  const authView = document.querySelector("#auth-view");
  const appShell = document.querySelector("#app-shell");
  const feedView = document.querySelector("#feed-view");
  const profileView = document.querySelector("#profile-view");
  const peopleList = document.querySelector("#people-list");
  const conversationList = document.querySelector("#conversation-list");
  const toast = document.querySelector("#toast");
  let currentUser = null;
  let activeChat = null;
  let chatPoller = null;
  let selectedPhoto = null;
  let authMode = "login";
  let toastTimer;

  const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
  const initials = (name) => String(name || "?").trim().split(/\s+/).slice(0, 2).map((part) => part[0] || "").join("").toUpperCase();
  const avatar = (name, size = "") => `<span class="avatar ${size}">${escapeHtml(initials(name))}</span>`;
  const formatDate = (date) => {
    const parsed = new Date(`${date.replace(" ", "T")}Z`);
    const seconds = Math.max(0, Math.floor((Date.now() - parsed.getTime()) / 1000));
    if (seconds < 60) return "just now";
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
    return parsed.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  };
  const showToast = (message) => {
    toast.textContent = message;
    toast.classList.add("visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("visible"), 2800);
  };

  async function api(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      headers: { ...(options.body ? { "Content-Type": "application/json" } : {}), ...options.headers },
    });
    const type = response.headers.get("content-type") || "";
    const result = type.includes("application/json") ? await response.json() : null;
    if (!response.ok) throw new Error(result?.error || "Something went wrong. Please try again.");
    return result;
  }

  function renderAuth() {
    const registering = authMode === "register";
    authView.innerHTML = `
      <div class="auth-scenery">
        <div class="auth-brand"><span class="brand-mark">b</span> bashiro</div>
        <div class="auth-copy">
          <span class="eyebrow">YOUR PEOPLE, YOUR PLACE</span>
          <h1>Life feels more<br><em>like life</em> together.</h1>
          <p>A little corner of the internet for your favorite faces, everyday moments, and conversations that matter.</p>
          <div class="auth-ornament"><span></span><span></span><span></span><span></span><span></span></div>
          <div class="auth-note">A more human kind of social.</div>
        </div>
        <div class="auth-scenery-foot">MAKE ROOM FOR THE GOOD STUFF.</div>
      </div>
      <div class="auth-form-side">
        <div class="auth-mobile-brand"><span class="brand-mark">b</span> bashiro</div>
        <div class="auth-form-wrap">
          <span class="eyebrow">${registering ? "COME ON IN" : "GOOD TO SEE YOU"}</span>
          <h2>${registering ? "Make yourself at home." : "Welcome back."}</h2>
          <p class="auth-subtitle">${registering ? "Your people are just a moment away." : "Pick up right where your people are."}</p>
          <form id="auth-form" class="form-stack">
            ${registering ? `
              <label>Your name<input name="displayName" autocomplete="name" maxlength="60" placeholder="What should we call you?" required></label>
              <label>Choose a username<input name="username" autocomplete="username" minlength="3" maxlength="24" pattern="[A-Za-z0-9_]+" placeholder="e.g. sam_sunshine" required></label>
              <label>Email address<input name="email" type="email" autocomplete="email" maxlength="254" placeholder="you@example.com" required></label>
            ` : `<label>Username or email<input name="identity" autocomplete="username" placeholder="Your username or email" required></label>`}
            <label>Password<input name="password" type="password" autocomplete="${registering ? "new-password" : "current-password"}" minlength="${registering ? "8" : "1"}" maxlength="128" placeholder="${registering ? "At least 8 characters" : "Your password"}" required></label>
            <button class="primary-button auth-submit" type="submit">${registering ? "Create your account" : "Sign in"} <span>→</span></button>
          </form>
          <p class="auth-switch">${registering ? "Already have a home here?" : "New around here?"} <button type="button" data-action="toggle-auth">${registering ? "Sign in" : "Create an account"}</button></p>
          <div class="form-error" id="auth-error" role="alert"></div>
        </div>
        <p class="auth-legal">By joining, you agree to treat people kindly. That's the whole vibe.</p>
      </div>`;
  }

  function renderProfileMini() {
    document.querySelector("#header-avatar").textContent = initials(currentUser.displayName);
    document.querySelector("#header-name").textContent = currentUser.displayName;
    document.querySelector("#profile-mini").innerHTML = `
      <div class="mini-cover"></div>
      <div class="mini-info">${avatar(currentUser.displayName, "avatar-large")}
        <strong>${escapeHtml(currentUser.displayName)}</strong><span>@${escapeHtml(currentUser.username)}</span>
        <button class="text-button" data-action="my-profile">View your profile <span>→</span></button>
      </div>`;
  }

  function postCard(post) {
    const authorName = post.display_name || post.displayName || currentUser.displayName;
    const username = post.username || currentUser.username;
    const comments = post.comments || [];
    return `<article class="card post-card" data-post-id="${post.id}">
      <header class="post-head"><button class="author-button" data-action="profile" data-username="${escapeHtml(username)}">${avatar(authorName)}<span><strong>${escapeHtml(authorName)}</strong><small>@${escapeHtml(username)} <i>·</i> ${escapeHtml(formatDate(post.created_at))}</small></span></button>
        ${username === currentUser.username ? `<button class="post-menu" aria-label="Your post">···</button>` : ""}
      </header>
      ${post.body ? `<p class="post-body">${escapeHtml(post.body).replace(/\n/g, "<br>")}</p>` : ""}
      ${post.imageUrl ? `<img class="post-image" src="${escapeHtml(post.imageUrl)}" alt="Photo shared by ${escapeHtml(authorName)}" loading="lazy">` : ""}
      <div class="post-stats"><span>${post.like_count ?? post.likeCount ?? 0} appreciations</span><button data-action="comments" data-post-id="${post.id}">${post.comment_count ?? post.commentCount ?? comments.length} notes</button></div>
      <div class="post-actions"><button data-action="like" class="${post.liked ? "liked" : ""}"><span>♡</span> ${post.liked ? "Appreciated" : "Appreciate"}</button><button data-action="comments" data-post-id="${post.id}"><span>◯</span> Leave a note</button><button data-action="share" data-post-id="${post.id}"><span>↗</span> Share</button></div>
      ${comments.length ? `<div class="comment-list">${comments.map((comment) => `<div class="comment">${avatar(comment.display_name, "avatar-tiny")}<p><strong>${escapeHtml(comment.display_name)}</strong> ${escapeHtml(comment.body)}</p></div>`).join("")}</div>` : ""}
      <form class="comment-form"><span class="avatar avatar-tiny">${escapeHtml(initials(currentUser.displayName))}</span><input name="body" placeholder="Leave a kind note…" maxlength="1000" required><button aria-label="Post comment">↑</button></form>
    </article>`;
  }

  async function loadFeed() {
    const { posts } = await api("/api/feed");
    feedView.innerHTML = `
      <div class="feed-heading"><div><div class="section-kicker">YOUR LITTLE CORNER</div><h1>News feed</h1></div><span class="feed-dot"></span></div>
      <section class="card composer" id="composer">
        <div class="composer-top">${avatar(currentUser.displayName)}<textarea id="post-body" maxlength="2000" rows="2" placeholder="What’s on your mind, ${escapeHtml(currentUser.displayName.split(" ")[0])}?"></textarea></div>
        <div id="photo-preview" class="photo-preview" hidden></div>
        <div class="composer-bottom"><label class="photo-pick"><span>▧</span> Add a photo<input id="photo-input" type="file" accept="image/jpeg,image/png,image/webp,image/gif" hidden></label><span id="char-count">0 / 2,000</span><button id="publish-post" class="primary-button" type="button">Share a moment <span>→</span></button></div>
      </section>
      <div class="feed-list">${posts.length ? posts.map(postCard).join("") : `<div class="card empty-state"><span class="empty-icon">✳</span><h2>Your story starts here.</h2><p>Share a moment or find someone new to say hello to.</p></div>`}</div>`;
    selectedPhoto = null;
    document.querySelector("#post-body").addEventListener("input", (event) => {
      document.querySelector("#char-count").textContent = `${event.target.value.length.toLocaleString()} / 2,000`;
    });
    document.querySelector("#photo-input").addEventListener("change", handlePhoto);
    document.querySelector("#publish-post").addEventListener("click", publishPost);
    feedView.hidden = false;
    profileView.hidden = true;
  }

  async function handlePhoto(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > 3 * 1024 * 1024) {
      event.target.value = "";
      return showToast("Choose a photo smaller than 3 MB.");
    }
    selectedPhoto = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    }).catch(() => null);
    if (!selectedPhoto) return showToast("This photo could not be opened.");
    const preview = document.querySelector("#photo-preview");
    preview.innerHTML = `<img src="${selectedPhoto}" alt="Photo preview"><button type="button" data-action="remove-photo" aria-label="Remove photo">×</button>`;
    preview.hidden = false;
  }

  async function publishPost() {
    const button = document.querySelector("#publish-post");
    const body = document.querySelector("#post-body").value;
    button.disabled = true;
    try {
      await api("/api/posts", { method: "POST", body: JSON.stringify({ body, image: selectedPhoto }) });
      showToast("Your moment is out in the world.");
      await loadFeed();
      await loadPeople();
    } catch (error) {
      showToast(error.message);
    } finally {
      if (button.isConnected) button.disabled = false;
    }
  }

  async function loadPeople(query = "") {
    const { users } = await api(`/api/users?q=${encodeURIComponent(query)}`);
    peopleList.innerHTML = users.length ? users.slice(0, 5).map((person) => `
      <div class="person-row">${avatar(person.displayName, "avatar-small")}<button class="person-name" data-action="profile" data-username="${escapeHtml(person.username)}"><strong>${escapeHtml(person.displayName)}</strong><small>@${escapeHtml(person.username)}</small></button><button class="mini-message" data-action="chat" data-username="${escapeHtml(person.username)}" aria-label="Message ${escapeHtml(person.displayName)}">↗</button></div>`).join("")
      : `<p class="quiet-empty">${query ? "No one found just yet." : "Your new friends will show up here."}</p>`;
  }

  async function loadConversations() {
    const { conversations } = await api("/api/conversations");
    conversationList.innerHTML = conversations.length ? conversations.slice(0, 5).map((person) => `
      <button class="conversation-row" data-action="chat" data-username="${escapeHtml(person.username)}">${avatar(person.displayName, "avatar-small")}<span><strong>${escapeHtml(person.displayName)}</strong><small>${escapeHtml(person.lastMessage)}</small></span></button>`).join("")
      : `<p class="quiet-empty">A good conversation starts with hello.</p>`;
  }

  async function openProfile(username) {
    stopChatPolling();
    try {
      const { user, posts } = await api(`/api/users/${encodeURIComponent(username)}`);
      feedView.hidden = true;
      profileView.hidden = false;
      profileView.innerHTML = `
        <div class="profile-banner"></div><section class="card profile-card">
          ${avatar(user.displayName, "avatar-profile")}
          <div class="profile-actions">${user.username === currentUser.username ? `<button class="secondary-button" data-action="edit-profile">Edit profile</button>` : `<button class="primary-button" data-action="chat" data-username="${escapeHtml(user.username)}">Message ${escapeHtml(user.displayName.split(" ")[0])} <span>↗</span></button>`}</div>
          <h1>${escapeHtml(user.displayName)}</h1><p class="profile-handle">@${escapeHtml(user.username)}</p>
          ${user.bio ? `<p class="profile-bio">${escapeHtml(user.bio)}</p>` : `<p class="profile-bio muted">A little mystery is nice too.</p>`}
          ${user.location ? `<p class="profile-location">⌖ &nbsp;${escapeHtml(user.location)}</p>` : ""}
          <p class="profile-joined">Here since ${escapeHtml(new Date(`${user.createdAt.replace(" ", "T")}Z`).toLocaleDateString(undefined, { month: "long", year: "numeric" }))}</p>
        </section>
        <div class="profile-post-heading"><div class="section-kicker">THE LITTLE THINGS</div><h2>${user.username === currentUser.username ? "Your moments" : `${escapeHtml(user.displayName.split(" ")[0])}’s moments`}</h2></div>
        <div class="feed-list">${posts.length ? posts.map((post) => postCard({ ...post, username: user.username, display_name: user.displayName })).join("") : `<div class="card empty-state"><p>No moments shared yet.</p></div>`}</div>`;
      if (user.username === currentUser.username) document.querySelector(".profile-actions").insertAdjacentHTML("afterbegin", "");
    } catch (error) {
      showToast(error.message);
    }
  }

  function openEditProfile() {
    document.querySelector("#modal-root").innerHTML = `
      <div class="modal-backdrop" data-action="close-modal"><section class="modal-card" role="dialog" aria-modal="true" aria-labelledby="edit-title">
        <button class="modal-close" data-action="close-modal" aria-label="Close">×</button><div class="section-kicker">A LITTLE UPDATE</div><h2 id="edit-title">Your profile</h2>
        <form id="profile-form" class="form-stack">
          <label>Your name<input name="displayName" maxlength="60" value="${escapeHtml(currentUser.displayName)}" required></label>
          <label>A little about you<textarea name="bio" maxlength="300" rows="3" placeholder="What makes you, you?">${escapeHtml(currentUser.bio)}</textarea></label>
          <label>Where you call home<input name="location" maxlength="80" value="${escapeHtml(currentUser.location)}" placeholder="City, country"></label>
          <button class="primary-button" type="submit">Save changes <span>→</span></button>
        </form></section></div>`;
    document.querySelector("#profile-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      try {
        const result = await api("/api/profile", { method: "PUT", body: JSON.stringify(Object.fromEntries(form)) });
        currentUser = result.user;
        document.querySelector("#modal-root").innerHTML = "";
        renderProfileMini();
        await openProfile(currentUser.username);
        showToast("Your profile looks lovely.");
      } catch (error) { showToast(error.message); }
    });
  }

  async function openChat(username) {
    stopChatPolling();
    try {
      const { users } = await api(`/api/users?q=${encodeURIComponent(username)}`);
      const person = users.find((item) => item.username.toLowerCase() === username.toLowerCase());
      if (!person) throw new Error("That person could not be found.");
      activeChat = person;
      feedView.hidden = true;
      profileView.hidden = false;
      await renderChat();
      chatPoller = setInterval(() => renderChat(true), 3000);
    } catch (error) { showToast(error.message); }
  }

  async function renderChat(poll = false) {
    if (!activeChat) return;
    const { messages } = await api(`/api/messages/${encodeURIComponent(activeChat.username)}`);
    if (poll && !document.querySelector("#chat-messages")) return;
    const wasNearBottom = !poll || profileView.scrollHeight - profileView.scrollTop - profileView.clientHeight < 130;
    if (poll) {
      document.querySelector("#chat-messages").innerHTML = messageMarkup(messages);
      if (wasNearBottom) document.querySelector("#chat-messages").scrollTop = document.querySelector("#chat-messages").scrollHeight;
      return;
    }
    profileView.innerHTML = `
      <section class="card chat-panel">
        <header class="chat-head"><button class="back-button" data-action="home" aria-label="Back to feed">←</button>${avatar(activeChat.displayName)}<span><strong>${escapeHtml(activeChat.displayName)}</strong><small>@${escapeHtml(activeChat.username)}</small></span><button class="chat-profile-link" data-action="profile" data-username="${escapeHtml(activeChat.username)}">View profile</button></header>
        <div class="chat-intro">${avatar(activeChat.displayName, "avatar-profile-small")}<strong>${escapeHtml(activeChat.displayName)}</strong><span>You’re at the beginning of something nice.</span></div>
        <div id="chat-messages" class="chat-messages">${messageMarkup(messages)}</div>
        <form id="chat-form" class="chat-form"><input name="body" maxlength="2000" placeholder="Write something kind…" autocomplete="off" required><button class="primary-button" aria-label="Send message">↑</button></form>
      </section>`;
    const messageBox = document.querySelector("#chat-messages");
    messageBox.scrollTop = messageBox.scrollHeight;
    document.querySelector("#chat-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      const input = event.currentTarget.elements.body;
      const text = input.value.trim();
      if (!text) return;
      try {
        await api(`/api/messages/${encodeURIComponent(activeChat.username)}`, { method: "POST", body: JSON.stringify({ body: text }) });
        input.value = "";
        await renderChat(true);
        await loadConversations();
      } catch (error) { showToast(error.message); }
    });
  }

  function messageMarkup(messages) {
    if (!messages.length) return `<div class="chat-empty">Say hello. You never know what lovely conversation might follow.</div>`;
    return messages.map((message, index) => {
      const mine = message.sender_id === currentUser.id;
      const previous = messages[index - 1];
      const grouped = previous && previous.sender_id === message.sender_id;
      return `<div class="message-row ${mine ? "mine" : "theirs"} ${grouped ? "grouped" : ""}"><p>${escapeHtml(message.body)}</p><time>${escapeHtml(formatDate(message.created_at))}</time></div>`;
    }).join("");
  }

  function stopChatPolling() {
    if (chatPoller) clearInterval(chatPoller);
    chatPoller = null;
    activeChat = null;
  }

  async function loadApp() {
    try {
      const { user } = await api("/api/me");
      currentUser = user;
      if (!currentUser) {
        authView.hidden = false;
        appShell.hidden = true;
        renderAuth();
        return;
      }
      authView.hidden = true;
      appShell.hidden = false;
      renderProfileMini();
      await Promise.all([loadFeed(), loadPeople(), loadConversations()]);
    } catch (error) {
      showToast(error.message);
    }
  }

  authView.addEventListener("click", (event) => {
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (action === "toggle-auth") {
      authMode = authMode === "login" ? "register" : "login";
      renderAuth();
    }
  });
  authView.addEventListener("submit", async (event) => {
    if (event.target.id !== "auth-form") return;
    event.preventDefault();
    const form = new FormData(event.target);
    const data = Object.fromEntries(form);
    const endpoint = authMode === "register" ? "/api/register" : "/api/login";
    const payload = authMode === "register" ? data : { identity: data.identity, password: data.password };
    const button = event.target.querySelector("button[type=submit]");
    button.disabled = true;
    try {
      const result = await api(endpoint, { method: "POST", body: JSON.stringify(payload) });
      currentUser = result.user;
      await loadApp();
    } catch (error) {
      document.querySelector("#auth-error").textContent = error.message;
      button.disabled = false;
    }
  });

  document.addEventListener("click", async (event) => {
    const target = event.target.closest("[data-action]");
    if (!target) return;
    const { action, username, postId } = target.dataset;
    try {
      if (action === "home") {
        stopChatPolling();
        await loadFeed();
      } else if (action === "my-profile") {
        await openProfile(currentUser.username);
      } else if (action === "profile") {
        await openProfile(username);
      } else if (action === "edit-profile") {
        openEditProfile();
      } else if (action === "chat") {
        await openChat(username);
      } else if (action === "messages") {
        const { conversations } = await api("/api/conversations");
        if (conversations[0]) await openChat(conversations[0].username);
        else showToast("Say hello to someone from People to know.");
      } else if (action === "logout") {
        stopChatPolling();
        await api("/api/logout", { method: "POST", body: "{}" });
        currentUser = null;
        authMode = "login";
        await loadApp();
      } else if (action === "focus-composer") {
        document.querySelector("#post-body")?.focus();
      } else if (action === "like") {
        const result = await api(`/api/posts/${target.closest("[data-post-id]").dataset.postId}/like`, { method: "POST", body: "{}" });
        target.classList.toggle("liked", result.liked);
        target.innerHTML = `<span>♡</span> ${result.liked ? "Appreciated" : "Appreciate"}`;
        target.closest(".post-card").querySelector(".post-stats span").textContent = `${result.count} appreciations`;
      } else if (action === "comments") {
        const card = target.closest(".post-card");
        card?.querySelector(".comment-form input")?.focus();
      } else if (action === "remove-photo") {
        selectedPhoto = null;
        document.querySelector("#photo-input").value = "";
        document.querySelector("#photo-preview").hidden = true;
      } else if (action === "close-modal") {
        if (event.target === target || target.classList.contains("modal-close")) document.querySelector("#modal-root").innerHTML = "";
      } else if (action === "share") {
        const url = `${location.origin}/#post-${postId}`;
        if (navigator.share) await navigator.share({ title: "A moment on Bashiro", url });
        else if (navigator.clipboard) {
          await navigator.clipboard.writeText(url);
          showToast("Link copied to your clipboard.");
        } else showToast("Sharing is not available in this browser.");
      }
    } catch (error) { showToast(error.message); }
  });

  document.addEventListener("submit", async (event) => {
    if (!event.target.matches(".comment-form")) return;
    event.preventDefault();
    const input = event.target.elements.body;
    const text = input.value.trim();
    if (!text) return;
    const postId = event.target.closest(".post-card").dataset.postId;
    try {
      await api(`/api/posts/${postId}/comments`, { method: "POST", body: JSON.stringify({ body: text }) });
      await loadFeed();
    } catch (error) { showToast(error.message); }
  });

  let searchTimer;
  document.querySelector("#people-search").addEventListener("input", (event) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => loadPeople(event.target.value).catch((error) => showToast(error.message)), 180);
  });

  loadApp();
})();
