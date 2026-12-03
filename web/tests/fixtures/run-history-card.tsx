import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import RunHistoryTable from '../../src/components/RunHistoryTable';

createRoot(document.getElementById('root')!).render(
  <BrowserRouter><RunHistoryTable policyId="42" /></BrowserRouter>,
);
