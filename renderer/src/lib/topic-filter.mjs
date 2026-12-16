// The topic filter of the post list. The page lists every article with its
// topics and links each topic to its own page; with JavaScript, the links
// become toggle buttons that narrow the list to the articles that have every
// pressed topic, and ?topic= in the address keeps the selection.

// The known topics that params names with ?topic=, once each, in order.
export function selectedTopics(params, known) {
  const selected = [];
  for (const topic of params.getAll("topic")) {
    if (known.has(topic) && !selected.includes(topic)) selected.push(topic);
  }
  return selected;
}

// Whether an article with topics has every selected topic.
export function matches(topics, selected) {
  return selected.every((topic) => topics.includes(topic));
}

// For each topic, the number of articles that would remain if it were
// pressed too: articles is a list of each article's topics.
export function counts(articles, selected, topics) {
  const remaining = articles.filter((item) => matches(item, selected));
  return new Map(topics.map((topic) => [topic, remaining.filter((item) => item.includes(topic)).length]));
}

// Turn the topic links of document into the filter, reading and writing the
// selection in the address through location and history.
export function enhanceTopicFilter(document, location, history) {
  const articles = [...document.querySelectorAll("[data-cfgb-topics]")].map((element) => ({
    element,
    topics: JSON.parse(element.dataset.cfgbTopics),
  }));
  const links = [...document.querySelectorAll("a[data-cfgb-topic]")];
  const status = document.querySelector("[data-cfgb-topic-status]");
  if (!articles.length || !links.length || !status) return;
  const buttons = links.map((link) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = link.className;
    button.dataset.cfgbTopic = link.dataset.cfgbTopic;
    button.append(...link.childNodes);
    link.replaceWith(button);
    return button;
  });
  const topics = [...new Set(buttons.map((button) => button.dataset.cfgbTopic))];
  const url = new URL(location.href);
  let selected = selectedTopics(url.searchParams, new Set(topics));
  const message = status.querySelector("[data-cfgb-topic-message]");
  const clear = status.querySelector("button");

  function update() {
    let shown = 0;
    for (const { element, topics: own } of articles) {
      element.hidden = !matches(own, selected);
      if (!element.hidden) shown++;
    }
    const remaining = counts(articles.map((item) => item.topics), selected, topics);
    for (const button of buttons) {
      const topic = button.dataset.cfgbTopic;
      const pressed = selected.includes(topic);
      button.setAttribute("aria-pressed", String(pressed));
      // A topic that no listed article has would empty the list.
      button.disabled = !pressed && remaining.get(topic) === 0;
      const count = button.querySelector(".topic-count");
      if (count) count.textContent = String(remaining.get(topic));
    }
    status.hidden = !selected.length;
    message.textContent = status.dataset.cfgbTopicStatus
      .replace("{shown}", String(shown))
      .replace("{total}", String(articles.length));
    url.searchParams.delete("topic");
    for (const topic of selected) url.searchParams.append("topic", topic);
    history.replaceState(history.state, "", url.pathname + url.search + url.hash);
  }

  for (const button of buttons) {
    button.addEventListener("click", () => {
      const topic = button.dataset.cfgbTopic;
      selected = selected.includes(topic) ? selected.filter((item) => item !== topic) : [...selected, topic];
      update();
    });
  }
  clear.addEventListener("click", () => {
    selected = [];
    update();
  });
  // A shared address with topics shows the list of topics on narrow screens.
  if (selected.length) {
    for (const details of document.querySelectorAll("details.topic-filter")) details.open = true;
  }
  update();
}
