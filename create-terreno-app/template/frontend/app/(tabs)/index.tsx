import {generateMutationId} from "@terreno/syncdb";
import {useEntityIds} from "@terreno/syncdb/react";
import {
  Box,
  Button,
  Card,
  CheckBox,
  Heading,
  IconButton,
  Page,
  Spinner,
  Text,
  TextField,
} from "@terreno/ui";
import {DateTime} from "luxon";
import type React from "react";
import {memo, useCallback, useState} from "react";
import {useSyncDbReady} from "@/hooks/useSyncDbReady";
import {
  type CreateTodoBody,
  type Todo,
  useCreateTodo,
  useDeleteTodo,
  useTodo,
  useUpdateTodo,
} from "@/store/syncDbSdk";

// Newest first. Optimistic creates stamp `created` locally, so order holds before the server acks.
const sortByCreatedDesc = (a: Todo, b: Todo): number => {
  const aMillis = a.created ? DateTime.fromISO(a.created).toMillis() : Number.MAX_SAFE_INTEGER;
  const bMillis = b.created ? DateTime.fromISO(b.created).toMillis() : Number.MAX_SAFE_INTEGER;
  if (aMillis !== bMillis) {
    return bMillis - aMillis;
  }
  return a._id < b._id ? -1 : 1;
};

const TodoRow: React.FC<{
  onDelete: (id: string) => void;
  onToggle: (id: string, completed: boolean) => void;
  id: string;
}> = memo(({id, onDelete, onToggle}) => {
  const {data: todo} = useTodo(id);
  const completed = Boolean(todo?.completed);
  const handleToggle = useCallback((): void => {
    onToggle(id, completed);
  }, [completed, id, onToggle]);
  const handleDelete = useCallback((): void => {
    onDelete(id);
  }, [id, onDelete]);

  if (!todo) {
    return null;
  }

  return (
    <Card marginBottom={2} testID={`todos-item-${id}`}>
      <Box alignItems="center" direction="row" justifyContent="between">
        <Box alignItems="center" direction="row" flex="grow" gap={2}>
          <Box
            accessibilityHint="Toggles whether this todo is completed"
            accessibilityLabel={`${completed ? "Mark as not done" : "Mark as done"}: ${todo.title}`}
            accessibilityRole="checkbox"
            accessibilityState={{checked: completed}}
            onClick={handleToggle}
            testID={`todos-item-checkbox-${id}`}
          >
            <CheckBox selected={completed} size="md" />
          </Box>
          <Text color={completed ? "secondaryLight" : "primary"} underline={completed}>
            {todo.title}
          </Text>
        </Box>
        <IconButton
          accessibilityLabel="Delete todo"
          iconName="trash"
          onClick={handleDelete}
          testID={`todos-item-delete-${id}`}
          variant="destructive"
        />
      </Box>
    </Card>
  );
});

TodoRow.displayName = "TodoRow";

/**
 * Local-first Todos screen. Reads come from the on-device SyncDB store; writes apply
 * optimistically and sync through the durable outbox.
 */
const TodosScreen: React.FC = () => {
  const isReady = useSyncDbReady();
  const todoIds = useEntityIds<Todo>("todos", {sort: sortByCreatedDesc});
  const [createTodo] = useCreateTodo();
  const [updateTodo] = useUpdateTodo();
  const [deleteTodo] = useDeleteTodo();
  const [title, setTitle] = useState<string>("");

  const handleAdd = useCallback((): void => {
    const trimmed = title.trim();
    if (!isReady || !trimmed) {
      return;
    }
    // Mint the id client-side so the optimistic row is addressable before the server acks.
    const id = generateMutationId();
    const data: CreateTodoBody = {
      _id: id,
      completed: false,
      created: DateTime.now().toISO() ?? undefined,
      title: trimmed,
    };
    createTodo({data, id});
    setTitle("");
  }, [createTodo, isReady, title]);

  const handleToggle = useCallback(
    (id: string, completed: boolean): void => {
      if (!isReady) {
        return;
      }
      updateTodo({data: {completed: !completed}, id});
    },
    [isReady, updateTodo]
  );

  const handleDelete = useCallback(
    (id: string): void => {
      if (!isReady) {
        return;
      }
      deleteTodo({id});
    },
    [deleteTodo, isReady]
  );

  const renderBody = (): React.ReactElement => {
    if (!isReady) {
      return (
        <Box alignItems="center" padding={4} testID="todos-loading">
          <Spinner />
        </Box>
      );
    }
    if (todoIds.length === 0) {
      return (
        <Box padding={4} testID="todos-empty">
          <Text color="secondaryLight">No todos yet</Text>
        </Box>
      );
    }
    return (
      <Box testID="todos-list">
        {todoIds.map((id) => (
          <TodoRow id={id} key={id} onDelete={handleDelete} onToggle={handleToggle} />
        ))}
      </Box>
    );
  };

  return (
    <Page navigation={undefined} title="Todos">
      <Box gap={4} padding={4} testID="todos-screen">
        <Heading>My Todos</Heading>
        <Box gap={2}>
          <TextField
            id="todos-title-input"
            onChange={setTitle}
            onEnter={handleAdd}
            placeholder="New todo"
            testID="todos-title-input"
            value={title}
          />
          <Button
            disabled={!isReady || !title.trim()}
            iconName="plus"
            onClick={handleAdd}
            testID="todos-add-button"
            text="Add"
          />
        </Box>
        {renderBody()}
      </Box>
    </Page>
  );
};

export default TodosScreen;
