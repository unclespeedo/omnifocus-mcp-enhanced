// Get tasks by custom perspective name (supports hierarchy)
// Improved from user-provided code

(() => {
  let perspectiveName = null;
  let window = null;
  let originalPerspective = null;
  let targetPerspective = null;

  try {
    // Get injected arguments
    perspectiveName = injectedArgs && injectedArgs.perspectiveName ? injectedArgs.perspectiveName : null;

    if (!perspectiveName) {
      throw new Error("Perspective name must not be empty");
    }

    // Look up the custom perspective by name
    targetPerspective = Perspective.Custom.byName(perspectiveName);
    if (!targetPerspective) {
      throw new Error(`Custom perspective named "${perspectiveName}" not found`);
    }

    window = document.windows[0];
    if (!window) {
      throw new Error("OmniFocus has no available window");
    }

    originalPerspective = window.perspective;
    window.perspective = targetPerspective;

    // Store all tasks keyed by task ID (supports hierarchy)
    let taskMap = {};

    // Walk the content tree and collect task info (including hierarchy)
    let rootNode = window.content.rootNode;

    const tagPathCache = {};
    function serializeTag(tag) {
      const leafId = tag && tag.id ? tag.id.primaryKey : null;
      if (leafId && tagPathCache[leafId]) return tagPathCache[leafId];

      const chain = [];
      const visited = {};
      let current = tag;
      let depth = 0;
      while (current && depth < 64) {
        let id = null;
        let name = null;
        let parent = null;
        try {
          id = current.id ? current.id.primaryKey : null;
          name = current.name || null;
          parent = current.parent || null;
        } catch (_error) {
          break;
        }
        if (id && visited[id]) break;
        if (id) visited[id] = true;
        if (name) chain.push({ id, name });
        current = parent;
        depth += 1;
      }

      chain.reverse();
      const leaf = chain.length > 0 ? chain[chain.length - 1] : { id: leafId, name: tag.name || "" };
      const result = {
        id: leafId || leaf.id,
        name: leaf.name,
        path: chain.length > 0 ? chain.map((item) => item.name).join(" / ") : leaf.name,
        ancestorIds: chain.slice(0, -1).map((item) => item.id).filter((id) => !!id),
      };
      if (leafId) tagPathCache[leafId] = result;
      return result;
    }

    function collectTasks(node, parentId) {
      if (node.object && node.object instanceof Task) {
        let t = node.object;
        let id = t.id.primaryKey;

        // Record task info (including hierarchy)
        taskMap[id] = {
          id: id,
          name: t.name,
          note: t.note || "",
          project: t.containingProject ? t.containingProject.name : (t.project ? t.project.name : null),
          tags: t.tags ? t.tags.map(serializeTag) : [],
          dueDate: t.dueDate ? t.dueDate.toISOString() : null,
          deferDate: t.deferDate ? t.deferDate.toISOString() : null,
          plannedDate: t.plannedDate ? t.plannedDate.toISOString() : null,
          completed: t.completed,
          flagged: t.flagged,
          estimatedMinutes: t.estimatedMinutes || null,
          repetitionRule: t.repetitionRule ? t.repetitionRule.toString() : null,
          creationDate: t.added ? t.added.toISOString() : null,
          completionDate: t.completedDate ? t.completedDate.toISOString() : null,
          parent: parentId,     // parent task ID
          children: [],         // child task ID list, filled in later
        };

        // Recurse into child tasks
        node.children.forEach(childNode => {
          if (childNode.object && childNode.object instanceof Task) {
            let childId = childNode.object.id.primaryKey;
            taskMap[id].children.push(childId);
            collectTasks(childNode, id);
          } else {
            collectTasks(childNode, id);
          }
        });
      } else {
        // Not a task node; recurse into child nodes
        node.children.forEach(childNode => collectTasks(childNode, parentId));
      }
    }

    // Start collecting tasks (root tasks have parent null)
    if (rootNode && rootNode.children) {
      rootNode.children.forEach(node => collectTasks(node, null));
    }

    // Compute total task count
    const taskCount = Object.keys(taskMap).length;

    // Return result (including hierarchy)
    const result = {
      success: true,
      perspectiveName: perspectiveName,
      perspectiveId: targetPerspective.identifier,
      count: taskCount,
      taskMap: taskMap
    };

    return JSON.stringify(result);

  } catch (error) {
    // Error handling
    const errorResult = {
      success: false,
      error: error.message || String(error),
      perspectiveName: perspectiveName || null,
      perspectiveId: null,
      count: 0,
      taskMap: {}
    };

    return JSON.stringify(errorResult);
  } finally {
    // Restore only when the window is still showing the perspective selected
    // by this script. If the user changed it during collection, preserve that.
    if (window && originalPerspective && window.perspective === targetPerspective) {
      try {
        window.perspective = originalPerspective;
      } catch (_restoreError) {
        // The read result remains valid even if OmniFocus rejects UI restoration.
      }
    }
  }
})();