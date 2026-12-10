export default {
  meta: { name: "crumble-comments" },
  rules: {
    "no-comments": {
      meta: {
        type: "suggestion",
        schema: [],
        messages: {
          comment: "Remove the comment; record decisions in docs/adr instead.",
        },
      },
      create(context) {
        return {
          Program() {
            for (const comment of context.sourceCode.getAllComments()) {
              if (comment.type !== "Shebang") {
                context.report({ loc: comment.loc, messageId: "comment" });
              }
            }
          },
        };
      },
    },
  },
};
