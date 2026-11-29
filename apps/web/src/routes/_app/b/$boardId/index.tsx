import { createFileRoute } from '@tanstack/react-router';
import { BoardView } from '@/features/board/board-view';

export const Route = createFileRoute('/_app/b/$boardId/')({
  component: BoardPage,
});

function BoardPage() {
  const { boardId } = Route.useParams();
  return <BoardView boardId={boardId} />;
}
