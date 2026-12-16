import { Navigate, Route, Routes } from 'react-router-dom'
import Layout from './components/Layout'
import Chat from './pages/Chat'
import Repos from './pages/Repos'
import Repo from './pages/Repo'
import Check from './pages/Check'
import Activity from './pages/Activity'
import Settings from './pages/Settings'
import Round from './pages/Round'
import Proposal from './pages/Proposal'
import Metrics from './pages/Metrics'
import Info from './pages/Info'

export default function App() {
  return (
    <Layout>
      <Routes>
        <Route path="/" element={<Chat />} />
        <Route path="/repos" element={<Repos />} />
        <Route path="/repos/:key" element={<Repo />} />
        <Route path="/repos/:key/checks/:check" element={<Check />} />
        <Route path="/rounds/:id" element={<Round />} />
        <Route path="/proposals/:id" element={<Proposal />} />
        <Route path="/activity" element={<Activity />} />
        <Route path="/metrics" element={<Metrics />} />
        <Route path="/quality" element={<Navigate to="/metrics" replace />} />
        <Route path="/info" element={<Info />} />
        <Route path="/settings" element={<Settings />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Layout>
  )
}
